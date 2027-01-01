import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { connect } from "../bridge/client";
import { MALFORMED_APPROVAL_ID, createTaskStore } from "../bridge/store";
import { ARMING_MS, SHOW_APPROVAL_DETAILS } from "./ApprovalCard";
import { Lexer } from "marked";
import { MD_MAX_CHARS } from "./markdown-reply";
import { Chat } from "./Chat";
import { parseEvent } from "../protocol";
import { TaskOwner } from "../bridge/owner";
import en from "../i18n/en.json";
import { GlobalShortcuts } from "../layout/GlobalShortcuts";
import { Palette, PaletteProvider } from "../layout/Palette";

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;

const client = { send: vi.fn(() => true), retry: vi.fn() };

function chatProgress() {
  const region = screen.getByTestId("chat-progress");
  expect(region).toHaveAttribute("role", "status");
  expect(region.closest('[aria-busy="true"], [aria-live="off"], [role="log"]')).toBeNull();
  expect(region).toHaveTextContent(/^$/);
  return region;
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  client.send.mockClear();
  client.retry.mockClear();
  useStore.setState(useStore.getInitialState(), true);
  useStore.getState().setConnection("open");
});
afterEach(() => vi.useRealTimers());

function managedChat() {
  const socket = {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
    onopen: () => {},
    onmessage: vi.fn<(message: { data: string }) => void>(),
    onclose: vi.fn<(event: { code: number }) => void>(),
  };
  const managed = connect({
    store: useStore,
    token: "fixture",
    socket: () => socket as unknown as WebSocket,
    stopReconnectOnAgentStop: true,
  });
  act(() => socket.onopen());
  render(<Chat client={managed} taskScoped />, { wrapper });
  return {
    managed,
    socket,
    receive: (frame: object) => act(() => socket.onmessage({ data: JSON.stringify(frame) })),
  };
}

describe("Chat", () => {
  it("keeps an escape-heavy managed draft, short by raw bytes but over the limit once escaped, and sends no frame (#507)", async () => {
    const { managed, socket } = managedChat();
    const draft = '"'.repeat(32_600); // 32,600 raw bytes, 65,200 escaped
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: draft } });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(socket.send.mock.calls.length).toBe(0);
    expect(screen.getByText(en["error.prompt_too_long"])).toHaveAttribute("role", "status");
    await waitFor(() => expect((composer as HTMLTextAreaElement).value).toBe(draft));
    expect(useStore.getState().messages).toHaveLength(0);
    managed.close();
  });

  it("keeps a managed draft exceeding the Bridge byte limit without sending it", async () => {
    const { managed, socket } = managedChat();
    const draft = "ก".repeat(21_675); // 65,025 bytes: one over the limit
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: draft } });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(socket.send.mock.calls.length).toBe(0);
    expect(screen.getByText(en["error.prompt_too_long"])).toHaveAttribute("role", "status");
    await waitFor(() => expect((composer as HTMLTextAreaElement).value.length).toBe(draft.length));
    expect(useStore.getState().messages).toHaveLength(0);
    managed.close();
  });

  it("keeps the racing managed prompt visibly uncertain after older output and terminal close", async () => {
    const { managed, socket, receive } = managedChat();
    const log = within(screen.getByRole("log"));
    await userEvent.type(screen.getByRole("textbox"), "keep this prompt");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByTestId("chat-progress")).toHaveTextContent("Sending…");
    receive({ type: "turn_started" });
    receive({ type: "text", text: "Earlier reply" });
    receive({ type: "turn_ended", stop_reason: "done" });
    expect(screen.getByTestId("chat-progress")).toHaveTextContent("Sending…");
    act(() => socket.onclose({ code: 4001 }));
    expect(log.getByText("Not sure this message was sent. Copy it to keep it.")).toBeVisible();
    expect(screen.getByText("keep this prompt")).toBeVisible();
    expect(screen.getByText("Earlier reply")).toBeVisible();
    expect(socket.send).toHaveBeenCalledTimes(1);
    managed.close();
  });

  it("retains a matching managed queue receipt across terminal close", async () => {
    const { managed, socket, receive } = managedChat();
    const progress = chatProgress();
    const log = within(screen.getByRole("log"));
    await userEvent.type(screen.getByRole("textbox"), "accepted prompt");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(progress).toHaveTextContent(en["chat.prompt_pending"]);
    const prompt = JSON.parse(socket.send.mock.calls[0]![0]);
    expect(prompt).toEqual({ type: "managed_prompt", id: 1, prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), text: "accepted prompt" });
    await userEvent.type(screen.getByRole("textbox"), "next draft");
    expect(screen.getByRole("textbox")).toHaveValue("next draft");
    // Nothing else is written until that reply is over: Send now adds to the queue (#message queue).
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.getByRole("button", { name: en["queue.add"] })).toBeEnabled();
    const mutations = new MutationObserver(() => {});
    mutations.observe(progress, { characterData: true, childList: true, subtree: true });
    receive({ type: "managed_prompt_queued", id: prompt.id + 1 });
    expect(progress).toHaveTextContent(en["chat.prompt_pending"]);
    expect(mutations.takeRecords()).toHaveLength(0);
    mutations.disconnect();
    receive({ type: "managed_prompt_queued", id: prompt.id });
    // Status by exception (#467): a received message says nothing, in the log or to a screen reader.
    expect(progress).toHaveTextContent(/^$/);
    expect(screen.getByTestId("chat-progress")).toBe(progress);
    act(() => socket.onclose({ code: 4001 }));
    expect(log.queryByText("Sent.")).toBeNull();
    expect(log.queryByText(en["chat.prompt_pending"])).toBeNull();
    expect(progress).toHaveTextContent(/^$/);
    expect(screen.getByRole("textbox")).toHaveValue("next draft");
    expect(screen.queryByText(/outcome unknown/)).not.toBeInTheDocument();
    managed.close();
  });

  it("shows no queue receipt in Japanese either, and keeps the message after disconnect", async () => {
    await i18n.changeLanguage("ja");
    const { managed, receive, socket } = managedChat();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "送信" }));
    receive({ type: "managed_prompt_queued", id: 1 });
    act(() => socket.onclose({ code: 4001 }));
    expect(within(screen.getByRole("log")).getByText("hello")).toBeVisible();
    expect(within(screen.getByRole("log")).queryByText(/送信しました/)).toBeNull();
    managed.close();
  });

  it("announces a managed receipt timeout, then a late receipt without reviving an older prompt's status", () => {
    vi.useFakeTimers();
    const { managed, receive } = managedChat();
    const progress = chatProgress();
    const log = within(screen.getByRole("log"));
    const send = (text: string) => {
      fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(progress).toHaveTextContent(en["chat.prompt_pending"]);
    };
    try {
      send("first prompt");
      // Deliver the scheduled receipt timeout without sleeping or depending on its duration.
      act(() => vi.runOnlyPendingTimers());
      expect(progress).toHaveTextContent(en["chat.prompt_unknown"]);
      expect(log.getByText(en["chat.prompt_unknown"])).toBeVisible();
      receive({ type: "managed_prompt_queued", id: 1 });
      expect(progress).toHaveTextContent(/^$/);
      send("second prompt");
      act(() => vi.runOnlyPendingTimers());
      expect(progress).toHaveTextContent(en["chat.prompt_unknown"]);
      send("third prompt");
      receive({ type: "managed_prompt_queued", id: 2 });
      expect(progress).toHaveTextContent(en["chat.prompt_pending"]);
      expect(screen.getByTestId("chat-progress")).toBe(progress);
    } finally {
      act(() => managed.close());
    }
  });

  describe("one mark and a status line while a turn runs (#481)", () => {
    const apply = (e: Parameters<ReturnType<typeof useStore.getState>["apply"]>[0]) => act(() => useStore.getState().apply(e, Date.now()));
    const line = () => document.querySelector("[data-turn-status]");
    const marks = () => [...document.querySelectorAll("svg[data-chela-mark]")];
    const progress = () => document.querySelector("[data-turn-progress]")!;
    const log = () => screen.getByRole("log");

    it("shows 'Looking into it…' with elapsed seconds, in text only, then the reply replaces it", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      render(<Chat client={client} />, { wrapper });
      apply({ type: "turn_started" });
      expect(line()).toHaveTextContent("Looking into it… 0s");
      act(() => { vi.advanceTimersByTime(3000); });
      expect(line()).toHaveTextContent("Looking into it… 3s");
      expect(line()!.querySelector("svg")).toBeNull();
      expect(line()!.getAttribute("role")).toBeNull();
      apply({ type: "text", text: "Hello there" });
      expect(screen.getByText("Hello there")).toBeInTheDocument();
      expect(line()).toBeNull();
    });

    it("the author line's mark is the only chela mark in the log, and it pinches while chela works", () => {
      render(<Chat client={client} />, { wrapper });
      apply({ type: "turn_started" });
      const inLog = [...log().querySelectorAll("svg[data-chela-mark]")];
      expect(inLog).toHaveLength(1);
      expect(inLog[0]).toHaveClass("chela-pinch");
      expect(inLog[0]!.getAttribute("width")).toBe("14");
      expect(marks().filter((m) => m.classList.contains("chela-pinch"))).toHaveLength(1);
    });

    it("the line follows the work: a running step names it, finishing it reads 'Writing the reply…', chela's plan reads 'Planning…'", () => {
      render(<Chat client={client} />, { wrapper });
      apply({ type: "turn_started" });
      apply({ type: "turn_phase", phase: "plan" });
      expect(line()).toHaveTextContent("Planning…");
      apply({ type: "tool_started", id: "a", name: "bash", detail: { kind: "command", subject: "python3" } });
      expect(line()).toHaveTextContent("Running a command…");
      apply({ type: "tool_finished", id: "a", ok: true, code: "ok" });
      expect(line()).toHaveTextContent("Writing the reply…");
    });

    it("an open ask reads 'Waiting for your OK' with no seconds, and the mark stops pinching until it is answered", () => {
      render(<Chat client={client} />, { wrapper });
      apply({ type: "turn_started" });
      apply({ type: "tool_started", id: "a", name: "bash", detail: { kind: "command", subject: "python3" } });
      apply({ type: "approval_asked", id: "ask", nonce: "n1", tool: "bash", action: "x", action_masked: true, reason: "r" });
      expect(line()).toHaveTextContent(/^Waiting for your OK$/);
      expect(log().querySelectorAll(".chela-pinch")).toHaveLength(0);
      expect(progress()).toHaveTextContent(/^$/);
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "ask", decision: "once", error: null }));
      expect(line()).toHaveTextContent("Running a command…");
      expect(log().querySelectorAll(".chela-pinch")).toHaveLength(1);
    });

    it("no mark pinches once the turn ends", () => {
      render(<Chat client={client} />, { wrapper });
      apply({ type: "turn_started" });
      apply({ type: "text", text: "Done." });
      apply({ type: "turn_ended", stop_reason: "end_turn" });
      expect(document.querySelectorAll(".chela-pinch")).toHaveLength(0);
      expect(line()).toBeNull();
    });

    it("a queued prompt (the last message is the person's): still exactly one pinching mark in the log", () => {
      render(<Chat client={client} />, { wrapper });
      apply({ type: "turn_started" });
      apply({ type: "text", text: "First part." });
      act(() => useStore.setState((s) => ({ messages: [...s.messages, { id: "u9", role: "user", text: "and then this" }] })));
      apply({ type: "tool_started", id: "a", name: "bash", detail: { kind: "command", subject: "python3" } });
      expect(log().querySelectorAll(".chela-pinch")).toHaveLength(1);
      expect(document.querySelectorAll("[data-turn-status]")).toHaveLength(1);
    });

    it("the progress region speaks the category once and stays empty while chela waits", () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      render(<Chat client={client} />, { wrapper });
      expect(progress()).toHaveAttribute("role", "status");
      apply({ type: "turn_started" });
      expect(progress()).toHaveTextContent("Looking into it…");
      apply({ type: "tool_started", id: "a", name: "bash", detail: { kind: "command", subject: "python3" } });
      expect(progress()).toHaveTextContent("Looking into it…");
      act(() => { vi.advanceTimersByTime(5000); });
      expect(progress()).toHaveTextContent(/^Running a command…$/);
    });

    it("is localized in Thai", async () => {
      await i18n.changeLanguage("th");
      render(<Chat client={client} />, { wrapper });
      apply({ type: "turn_started" });
      expect(line()).toHaveTextContent("กำลังดูเรื่องนี้ให้… 0 วินาที");
    });
  });

  it("sends a typed prompt as a prompt command and records it", async () => {
    render(<Chat client={client} />, { wrapper });
    await userEvent.type(screen.getByRole("textbox"), "list files");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(client.send).toHaveBeenCalledWith({ type: "prompt", text: "list files" });
    expect(useStore.getState().messages.map((m) => m.text)).toEqual(["list files"]);
  });

  it("Thai IME (F20): the Enter that commits a composition does not send; a plain Enter does", async () => {
    render(<Chat client={client} />, { wrapper });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "สรุปไฟล์");
    // Chromium marks the commit Enter isComposing; WebKit (WKWebView) has already ended the composition: keyCode 229 only.
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    expect(client.send).not.toHaveBeenCalled();
    expect(box).toHaveValue("สรุปไฟล์");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(client.send).toHaveBeenCalledWith({ type: "prompt", text: "สรุปไฟล์" }));
  });

  it("keeps the default Send disabled when unavailable and retains a draft on disconnect", async () => {
    render(<Chat client={client} />, { wrapper });
    const input = screen.getByRole("textbox");
    const send = screen.getByRole("button", { name: "Send" });
    expect(input).toHaveAttribute("id", "composer-input");
    expect(send).toBeDisabled();
    await userEvent.type(input, "keep this draft");
    expect(send).toBeEnabled();
    act(() => useStore.getState().setConnection("closed"));
    expect(input).toHaveValue("keep this draft");
    expect(send).toBeDisabled();
    await userEvent.click(send);
    expect(client.send).not.toHaveBeenCalled();
  });

  it("does not record a prompt that could not be sent", async () => {
    client.send.mockReturnValueOnce(false);
    render(<Chat client={client} />, { wrapper });
    await userEvent.type(screen.getByRole("textbox"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(useStore.getState().messages).toEqual([]);
  });

  it("offers Stop while running and sends interrupt", async () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "turn_started" }));
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(client.send).toHaveBeenCalledWith({ type: "interrupt" });
  });

  it("Esc in the composer while running does not stop the reply (#259)", async () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "turn_started" }));
    screen.getByRole("textbox").focus();
    await userEvent.keyboard("{Escape}");
    expect(client.send).not.toHaveBeenCalledWith({ type: "interrupt" });
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("Stop still sends interrupt after Esc in the composer (#259)", async () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "turn_started" }));
    screen.getByRole("textbox").focus();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect((client.send.mock.calls as unknown[][]).filter(([m]) => (m as { type?: string } | undefined)?.type === "interrupt")).toHaveLength(1);
  });

  it("shows the stopped notice and no restart control (I-L)", () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "agent_stopped", reason: "write_failed" }));
    expect(screen.getByRole("alert")).toHaveTextContent("chela stopped.");
    expect(screen.getByRole("alert")).toHaveTextContent("Restart chela app to continue.");
    expect(screen.queryByRole("button", { name: /restart/i })).toBeNull();
  });

  it("maps a refused command to plain text and an unknown code to a generic line", () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "error", code: "write_failed" }));
    expect(screen.getByText("chela could not be reached.")).toBeInTheDocument();
    act(() => useStore.getState().apply({ type: "error", code: "brand_new" }));
    expect(screen.getByText("Something went wrong (brand_new).")).toBeInTheDocument();
  });

  it("says when the connection is lost", () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().setConnection("closed"));
    expect(screen.getByText(en["status.reconnecting"]).closest('[role="status"]')).toHaveTextContent(en["status.reconnecting_body"]);
    // The old line is gone, and a connection that was never open keeps its short line instead of the banner.
    expect(screen.queryByText("Connection lost. Trying again…")).toBeNull();
    act(() => useStore.getState().setConnection("open"));
    expect(screen.queryByText(en["status.reconnecting"])).toBeNull();
  });

  it("offers an accessible retry once failed, keeps the conversation and calls retry", async () => {
    useStore.getState().addUser("kept");
    render(<Chat client={client} />, { wrapper });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    act(() => useStore.getState().setConnection("failed"));
    expect(screen.getByText(en["status.failed"])).toHaveAttribute("role", "status");
    client.retry.mockImplementationOnce(() => { useStore.getState().setConnection("connecting"); });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("log", { name: "Conversation" })).toHaveFocus();
    expect(client.retry).toHaveBeenCalledTimes(1);
    expect(useStore.getState().messages.map((m) => m.text)).toEqual(["kept"]);
  });

  it("puts the connected conversation in keyboard tab order", async () => {
    useStore.getState().setConnection("open");
    render(<Chat client={client} />, { wrapper });
    await userEvent.tab();
    expect(screen.getByRole("log", { name: "Conversation" })).toHaveFocus();
    await userEvent.tab();
    const composer = screen.getByRole("textbox", { name: "Message to chela" });
    expect(composer).toHaveFocus();
    expect(composer).toHaveAttribute("id", "composer-input");
  });

  it("shows no retry while connecting, closed, or when the agent has stopped", () => {
    render(<Chat client={client} />, { wrapper });
    for (const c of ["connecting", "closed"] as const) {
      act(() => useStore.getState().setConnection(c));
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    }
    act(() => {
      useStore.getState().setConnection("failed");
      useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" });
    });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  describe("Long text", () => {
    it("wraps long unbroken paths and URLs inside both message bubbles (F14)", () => {
      useStore.getState().addUser("/Users/someone/" + "very-long-folder-name/".repeat(8));
      useStore.getState().apply({ type: "text", text: "https://example.com/" + "a".repeat(200) });
      render(<Chat client={client} />, { wrapper });
      const wrapped = Array.from(document.querySelectorAll('[class*="overflow-wrap:anywhere"]'));
      expect(wrapped).toHaveLength(2);
      expect(wrapped[0]).toHaveTextContent("very-long-folder-name");
      expect(wrapped[1]).toHaveTextContent("https://example.com/");
    });
  });

  describe("status by exception (#467)", () => {
    it("says nothing while all is well: no Connected line, no check mark, in English and Thai", async () => {
      render(<Chat client={client} />, { wrapper });
      expect(screen.queryByText(/Connected/)).toBeNull();
      expect(screen.queryByText("✓")).toBeNull();
      await act(() => i18n.changeLanguage("th"));
      expect(screen.queryByText("เชื่อมต่อแล้ว")).toBeNull();
    });

    it("the first connect keeps its short line; only a connection lost after it was open is a banner", () => {
      useStore.getState().setConnection("connecting");
      useStore.setState({ connection: "connecting" });
      render(<Chat client={client} />, { wrapper });
      expect(screen.getByText(en["status.connecting"])).toHaveAttribute("role", "status");
      expect(screen.queryByText(en["status.reconnecting"])).toBeNull();
    });

    it("shows Reconnecting… as a status banner when a connection that was open is lost, and clears it when back", () => {
      render(<Chat client={client} />, { wrapper });
      for (const c of ["closed", "connecting"] as const) {
        act(() => useStore.getState().setConnection(c));
        expect(screen.getByText(en["status.reconnecting"]).closest('[role="status"]')).toHaveTextContent(en["status.reconnecting_body"]);
      }
      act(() => useStore.getState().setConnection("failed"));
      expect(screen.queryByText(en["status.reconnecting"])).toBeNull();
      expect(screen.getByText(en["status.failed"])).toHaveAttribute("role", "status");
    });

    it("an error on an open socket shows its own line and no Connected", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().fail("prompt_too_long"));
      expect(screen.queryByText(/Connected/)).toBeNull();
      expect(screen.getByText(en["error.prompt_too_long"])).toHaveAttribute("role", "status");
    });

    it("never hides or replaces a stopped agent", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" }));
      expect(screen.queryByText(en["status.reconnecting"])).toBeNull();
      expect(screen.getByText("chela stopped.")).toBeInTheDocument();
    });

    it("is independent of the approval card", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => {
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "approval_asked", id: "a1", nonce: "n1", tool: "t", action: "x", action_masked: true, reason: "r" });
      });
      expect(screen.getByRole("group", { name: "chela wants to take an action" })).toBeInTheDocument();
    });
  });

  describe("recovered approval status", () => {
    const WAIT = /this app lost the request when the connection dropped/;
    const status = (waiting: boolean) => act(() => useStore.getState().apply({ type: "approval_status", waiting }));

    it("shows the lost-request line from the bridge's status alone, with no turn, no message, no card and no control", () => {
      render(<Chat client={client} />, { wrapper });
      const empty = screen.getAllByRole("status").filter((node) => node.textContent === "");
      status(true);
      const line = screen.getByText(WAIT);
      expect(empty).toContain(line);
      expect(useStore.getState().running).toBe(false);
      expect(useStore.getState().messages).toEqual([]);
      expect(screen.queryByRole("button", { name: /approve|allow|deny|don't allow/i })).toBeNull();
      expect(screen.queryByRole("group")).toBeNull();
      expect(screen.getByText(WAIT)).toHaveAttribute("role", "status");
      status(false);
      expect(screen.queryByText(WAIT)).toBeNull();
    });

    it("offers the Stop the line asks for, even with no turn on this socket, and Stop sends interrupt (the bridge forwards it)", async () => {
      render(<Chat client={client} />, { wrapper });
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      status(true);
      expect(screen.getByText(/Press Stop to cancel this reply/)).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(client.send).toHaveBeenCalledWith({ type: "interrupt" });
      status(false);
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    });

    it("is the only source once received: a live ask cannot show it, a live resolve cannot hide it", () => {
      render(<Chat client={client} />, { wrapper });
      status(false);
      act(() => {
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "approval_asked", id: "a", nonce: "n1", tool: "t", action: "x", action_masked: true, reason: "r" });
      });
      expect(screen.queryByText(WAIT)).toBeNull();
      status(true);
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "reject", error: null }));
      expect(screen.getByText(WAIT)).toBeInTheDocument();
      expect(screen.queryByRole("group")).toBeNull();
    });

    it("chela withdrawing the request (approval_cancelled) settles the card with its own line and hides the recovered Stop", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => {
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "approval_asked", id: "a", nonce: "n1", tool: "t", action: "x", action_masked: true, reason: "r" });
      });
      status(true);
      expect(screen.getByRole("group", { name: "chela wants to take an action" })).toBeInTheDocument();
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "reject", error: "approval_cancelled" }));
      status(false);
      expect(screen.queryByRole("group")).toBeNull();
      expect(screen.queryByRole("button", { name: /allow|deny/i })).toBeNull();
      expect(screen.getByText(en["approval.outcome.cancelled"])).toBeInTheDocument();
      expect(useStore.getState().denied).toBe(false);
      // The turn then ends: no card, no wait, no Stop.
      act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "end_turn" }));
      expect(screen.queryByText(WAIT)).toBeNull();
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    });

    it("a recovered wait that chela withdraws clears the lost-request line and its Stop", () => {
      render(<Chat client={client} />, { wrapper });
      status(true);
      expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
      // A reconnected socket has no card for the id: the resolution changes nothing, the cleared status hides Stop.
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "reject", error: "approval_cancelled" }));
      status(false);
      expect(screen.queryByText(WAIT)).toBeNull();
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    });

    it("never shows for a stopped agent or a closed connection, and is Thai in Thai", async () => {
      render(<Chat client={client} />, { wrapper });
      status(true);
      act(() => useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" }));
      expect(screen.queryByText(WAIT)).toBeNull();
      act(() => useStore.setState({ stopped: null }));
      act(() => useStore.getState().setConnection("closed"));
      expect(screen.queryByText(WAIT)).toBeNull();
      await i18n.changeLanguage("th");
      act(() => {
        useStore.getState().setConnection("open");
        useStore.getState().apply({ type: "approval_status", waiting: true });
      });
      expect(screen.getByText(/แอปนี้ไม่ได้รับคำขอเพราะการเชื่อมต่อหลุด กดหยุดเพื่อยกเลิก/)).toBeInTheDocument();
    });
  });

  describe("approval card", () => {
    const TITLE = "chela wants to take an action";
    const startAndAsk = () =>
      act(() => {
        const s = useStore.getState();
        s.apply({ type: "turn_started" });
        s.apply({ type: "approval_asked", id: "secret-id", nonce: "n1", tool: "secret-tool", action: "secret-action", action_masked: true, reason: "secret-reason" });
      });

    it("shows a card with buttons, no id, tool or reason, and clears it on the matching resolution", async () => {
      render(<Chat client={client} />, { wrapper });
      expect(screen.queryByRole("group")).toBeNull();
      startAndAsk();
      expect(screen.getByRole("group", { name: TITLE })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();
      expect(screen.queryByText(/this app lost the request/)).toBeNull();
      expect(document.body.textContent).not.toContain("secret-tool");
      expect(document.body.textContent).not.toContain("secret-reason");
      expect(document.body.textContent).not.toContain("secret-id");
      if (SHOW_APPROVAL_DETAILS) {
        await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
        expect(document.body.textContent).toContain("secret-action");
      }
      expect(document.body.textContent).not.toContain("secret-reason");
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision: "once", error: null }));
      expect(screen.queryByRole("group")).toBeNull();
      expect(screen.getByText("You allowed it. chela is continuing.")).toHaveAttribute("role", "status");
    });

    it.each([
      ["Allow", "approval.sending", { type: "approval_resolved", id: "secret-id", decision: "once", error: null }],
      ["Stop", "approval.stopping", { type: "turn_ended", stop_reason: "interrupted" }],
    ] as const)("announces %s progress outside the busy log until the card is cleared", async (button, key, end) => {
      render(<Chat client={client} />, { wrapper });
      const progress = chatProgress();
      startAndAsk();
      const group = screen.getByRole("group");
      expect(group.closest('[aria-busy="true"][role="log"]')).not.toBeNull();
      expect(progress.closest('[aria-busy="true"], [aria-live="off"]')).toBeNull();
      if (button === "Allow") await waitFor(() => expect(group).toHaveAttribute("data-armed"));
      fireEvent.click(screen.getByRole("button", { name: button }));
      expect(progress).toHaveTextContent(en[key]);
      const inline = within(group).getByText(en[key]);
      expect(inline).toBeVisible();
      expect(inline.closest('[role="status"], [aria-live]')).toBe(screen.getByRole("log"));
      act(() => useStore.getState().apply(end));
      expect(group).not.toBeInTheDocument();
      expect(screen.getByTestId("chat-progress")).toBe(progress);
      expect(progress).toHaveTextContent(/^$/);
    });

    it("reads 'Waiting for your OK' while a card shows and the work again afterwards (#481)", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      expect(document.querySelector("[data-turn-status]")).toHaveTextContent(/^Waiting for your OK$/);
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision: "once", error: null }));
      expect(document.querySelector("[data-turn-status]")).toHaveTextContent(/Looking into it…/);
    });

    it.each([
      ["reject", null, "Not done — you said no"],
      ["once", null, "You allowed it. chela is continuing."],
      ["reject", "raw ack text", "This request ended before your answer reached chela, so chela didn't do it."],
    ])("outcome %s / error %s shows its line, never the raw error, and clears on the next turn", (decision, error, line) => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision, error }));
      expect(screen.getByText(line)).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("raw ack text");
      act(() => useStore.getState().apply({ type: "turn_started" }));
      expect(screen.queryByText(line)).toBeNull();
    });

    it.each([
      ["once", null, "You allowed it. chela is continuing."],
      ["reject", "raw ack text", "This request ended before your answer reached chela, so chela didn't do it."],
    ])("outcome %s / error %s: the line goes when the turn ends", (decision, error, line) => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision, error }));
      expect(screen.getByText(line)).toBeInTheDocument();
      act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }));
      expect(screen.queryByText(line)).toBeNull();
      expect(screen.queryByText("Not done — you said no")).toBeNull();
    });

    it("a Deny stays the turn's result after the turn ends, even after a later Allow in the same turn (✕, never ✓)", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => {
        const s = useStore.getState();
        s.apply({ type: "approval_resolved", id: "secret-id", decision: "reject", error: null });
        s.apply({ type: "approval_asked", id: "b", nonce: "n-b", tool: "bash", action: "ls", action_masked: true, reason: "r" });
        s.apply({ type: "approval_resolved", id: "b", decision: "once", error: null });
        s.apply({ type: "turn_ended", stop_reason: "done" });
      });
      expect(screen.queryByText("You allowed it. chela is continuing.")).toBeNull();
      expect(screen.getByText("Not done — you said no")).toHaveTextContent("✕Not done — you said no");
      act(() => useStore.getState().apply({ type: "turn_started" }));
      expect(screen.queryByText("Not done — you said no")).toBeNull();
    });

    it("shows one card at a time, oldest first, with how many are open; the next one is a new card", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => {
        const s = useStore.getState();
        s.apply({ type: "approval_asked", id: "b", nonce: "n-b", tool: "edit_file", action: "edit b", action_masked: true, reason: "r" });
        s.apply({ type: "approval_asked", id: "c", nonce: "n-c", tool: "web_fetch", action: "get c", action_masked: true, reason: "r" });
      });
      expect(screen.getAllByRole("group")).toHaveLength(1);
      expect(screen.getByRole("group", { name: `${TITLE} 1 of 3` })).toBeInTheDocument();
      const first = screen.getByRole("group");
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision: "once", error: null }));
      const next = screen.getByRole("group", { name: "chela wants to change a file 1 of 2" });
      expect(next).not.toBe(first);
      expect(next).not.toHaveAttribute("data-armed");
    });

    it("a double-click on Allow answers the first card only: the next card is not armed yet (#251)", () => {
      vi.useFakeTimers();
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => useStore.getState().apply({ type: "approval_asked", id: "b", nonce: "n-b", tool: "bash", action: "rm b", action_masked: true, reason: "r" }));
      const first = screen.getByRole("group", { name: `${TITLE} 1 of 2` });
      act(() => vi.advanceTimersByTime(ARMING_MS));
      expect(first).toHaveAttribute("data-armed");
      fireEvent.click(within(first).getByRole("button", { name: "Allow" }));
      // Resolve the first ask between clicks without advancing the replacement's arming clock.
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision: "once", error: null }));
      const next = screen.getByRole("group", { name: "chela wants to run a command" });
      expect(next).not.toHaveAttribute("data-armed");
      fireEvent.click(within(next).getByRole("button", { name: "Allow" }));
      expect((client.send as ReturnType<typeof vi.fn>).mock.calls.map(([c]) => c)).toEqual([
        { type: "approval_reply", id: "secret-id", nonce: "n1", decision: "once" },
      ]);
    });

    it("announces a new ask once, politely, and never moves focus", () => {
      render(<Chat client={client} />, { wrapper });
      const composer = screen.getByRole("textbox");
      composer.focus();
      startAndAsk();
      const live = screen.getByText(`Request 1: ${TITLE}. chela needs your OK.`);
      expect(live.closest("[aria-live=polite]")).not.toBeNull();
      expect(composer).toHaveFocus();
      expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "Allow" }));
    });

    it("announces asks that arrive together in one update with one line that counts them all", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => {
        const s = useStore.getState();
        s.apply({ type: "turn_started" });
        s.apply({ type: "approval_asked", id: "a", nonce: "n-a", tool: "bash", action: "x", action_masked: true, reason: "r" });
        s.apply({ type: "approval_asked", id: "b", nonce: "n-b", tool: "edit_file", action: "y", action_masked: true, reason: "r" });
        s.apply({ type: "approval_asked", id: "c", nonce: "n-c", tool: "web_fetch", action: "z", action_masked: true, reason: "r" });
      });
      const region = screen.getByText("Requests 1 to 3: chela needs your OK for 3 things. Shown first: chela wants to run a command.");
      expect(region.closest("[aria-live=polite]")).not.toBeNull();
      act(() => useStore.getState().apply({ type: "approval_asked", id: "d", nonce: "n-d", tool: "bash", action: "w", action_masked: true, reason: "r" }));
      expect(region).toHaveTextContent("Request 4: chela wants to run a command. chela needs your OK.");
    });

    it("announces every new ask with its own text, even an identical one behind the shown card, and the next card when it moves up", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      const region = screen.getByText(`Request 1: ${TITLE}. chela needs your OK.`);
      act(() => useStore.getState().apply({ type: "approval_asked", id: "b", nonce: "n-b", tool: "secret-tool", action: "x", action_masked: true, reason: "r" }));
      expect(region).toHaveTextContent(`Request 2: ${TITLE}. chela needs your OK.`);
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision: "once", error: null }));
      expect(region).toHaveTextContent(`Next request, 1 of 1: ${TITLE}.`);
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "b", decision: "once", error: null }));
      expect(region).toHaveTextContent("");
    });

    it("announces the next card moving up even when a new ask arrives in the same update", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => useStore.getState().apply({ type: "approval_asked", id: "b", nonce: "n-b", tool: "secret-tool", action: "x", action_masked: true, reason: "r" }));
      const region = screen.getByText(`Request 2: ${TITLE}. chela needs your OK.`);
      act(() => {
        const s = useStore.getState();
        s.apply({ type: "approval_resolved", id: "secret-id", decision: "once", error: null });
        s.apply({ type: "approval_asked", id: "c", nonce: "n-c", tool: "bash", action: "y", action_masked: true, reason: "r" });
      });
      expect(region).toHaveTextContent(`Next request, 1 of 2: ${TITLE}. Request 3: chela wants to run a command. chela needs your OK.`);
    });

    it("never shows a card on a task that only got the channel-unavailable notice", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().apply({ type: "activity", category: "approval_channel_unavailable" }));
      expect(screen.queryByRole("group")).toBeNull();
      expect(screen.queryByRole("button", { name: /allow/i })).toBeNull();
    });

    it("shows no card when not interactive", () => {
      render(<Chat client={client} interactive={false} />, { wrapper });
      startAndAsk();
      expect(screen.queryByRole("group")).toBeNull();
    });

    it("is Thai when the language is Thai", async () => {
      await i18n.changeLanguage("th");
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      expect(screen.getByRole("group", { name: "chela ขอดำเนินการบางอย่าง" })).toBeInTheDocument();
      expect(screen.getByText("chela ต้องการทำสิ่งที่ต้องขออนุญาตคุณ")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "อนุญาต" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "ไม่อนุญาต" })).toBeInTheDocument();
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision: "reject", error: null }));
      expect(screen.getByText("ไม่ได้ทำ — คุณไม่อนุญาต")).toBeInTheDocument();
    });

    it("stays visible next to a later non-fatal error", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => useStore.getState().apply({ type: "error", code: "input_rejected" }));
      expect(screen.getByRole("group")).toBeInTheDocument();
      expect(screen.getByText(/input_rejected/)).toBeInTheDocument();
      expect(screen.getByRole("group")).not.toContainElement(screen.getByText(/input_rejected/));
    });

    it("stays visible when the error came first and the ask second", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => {
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "error", code: "input_rejected" });
      });
      expect(screen.queryByRole("group")).toBeNull();
      act(() => useStore.getState().apply({ type: "approval_asked", id: "a", nonce: "n-a", tool: "t", action: "x", action_masked: true, reason: "r" }));
      expect(screen.getByRole("group")).toBeInTheDocument();
      expect(screen.getByText(/input_rejected/)).toBeInTheDocument();
    });

    it("keeps the same denial announcement when the turn ends", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision: "reject", error: null }));
      const outcome = screen.getByText("Not done — you said no");
      expect(outcome).toHaveAttribute("role", "status");
      expect(outcome).toHaveTextContent("✕Not done — you said no");
      expect(document.body.textContent).not.toContain("✓ Not done");
      const mutations = new MutationObserver(() => {});
      mutations.observe(outcome, { characterData: true, childList: true, subtree: true });
      act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }));
      expect(screen.getByText("Not done — you said no")).toBe(outcome);
      expect(mutations.takeRecords()).toHaveLength(0);
      mutations.disconnect();
    });

    it("Stop on a waiting card: the card goes, 'Stopped by you' ■ shows, never ✓, and clears on the next turn", async () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      await userEvent.click(screen.getByRole("button", { name: "Stop" }));
      act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "interrupted" }));
      expect(screen.queryByRole("group")).toBeNull();
      const line = screen.getByText("Stopped by you");
      expect(line).toHaveAttribute("role", "status");
      expect(line).toHaveTextContent("■Stopped by you");
      expect(line.textContent).not.toContain("✓");
      act(() => useStore.getState().apply({ type: "turn_started" }));
      expect(screen.queryByText("Stopped by you")).toBeNull();
    });

    it("an interrupted turn the user did not stop is never 'Stopped by you'", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "interrupted" }));
      expect(screen.queryByText("Stopped by you")).toBeNull();
    });

    it("the bridge's malformed id (#200) gets no card and no Allow: an honest status line instead", async () => {
      render(<Chat client={client} />, { wrapper });
      act(() => {
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "approval_asked", id: MALFORMED_APPROVAL_ID, nonce: `n-${MALFORMED_APPROVAL_ID}`, tool: "bash", action: "ls", action_masked: true, reason: "r" });
      });
      expect(screen.queryByRole("group")).toBeNull();
      expect(screen.queryByRole("button", { name: /allow|deny/i })).toBeNull();
      expect(screen.getByText(/this app can't answer this request\. Press Stop/)).toHaveAttribute("role", "status");
      expect(screen.queryByText(/lost the request/)).toBeNull();
      await i18n.changeLanguage("th");
      expect(screen.getByText(/แอปนี้ตอบคำขอนี้ไม่ได้/)).toBeInTheDocument();
    });

    it("an auto-denied request (#200) never shows a card, says the app declined it, and sends nothing", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => {
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "approval_auto_denied", id: MALFORMED_APPROVAL_ID, code: "malformed_approval" });
      });
      expect(screen.queryByRole("group")).toBeNull();
      expect(screen.queryByRole("button", { name: /allow|deny/i })).toBeNull();
      expect(screen.getByText("chela asked to do something this app couldn't show you, so the app said no for you.")).toHaveAttribute("role", "status");
      expect(document.body.textContent).not.toContain(MALFORMED_APPROVAL_ID);
      expect(client.send).not.toHaveBeenCalled();
    });

    it("moves focus to the composer when the card it held goes away, and leaves focus alone otherwise", async () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      await vi.waitFor(() => expect(screen.getByRole("group")).toHaveAttribute("data-armed"), { timeout: 3000 });
      await userEvent.click(screen.getByRole("button", { name: "Show the actual command" }));
      screen.getByRole("button", { name: "Allow" }).focus();
      await userEvent.keyboard("{Control>}{Enter}{/Control}");
      expect(client.send).toHaveBeenCalledWith({ type: "approval_reply", id: "secret-id", nonce: "n1", decision: "once" });
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision: "once", error: null }));
      expect(screen.getByRole("textbox")).toHaveFocus();
    });

    it("Esc in the composer never denies a waiting card", async () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      await userEvent.click(screen.getByRole("textbox"));
      await userEvent.keyboard("{Escape}{Control>}{Enter}{/Control}");
      expect(JSON.stringify(client.send.mock.calls)).not.toContain("approval_reply");
      expect(screen.getByRole("group")).toBeInTheDocument();
    });

    it("keeps the card and shows the localized failure when Stop cannot be sent, with no approval command", async () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      client.send.mockReturnValueOnce(false);
      await userEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(client.send).toHaveBeenCalledTimes(1);
      expect(client.send).toHaveBeenCalledWith({ type: "interrupt" });
      expect(screen.getByRole("group")).toBeInTheDocument();
      expect(screen.getByText(/Stop could not be sent/)).toBeInTheDocument();
    });

    it("control: a healthy Stop sends only interrupt and leaves no failure", async () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      await userEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(client.send.mock.calls).toEqual([[{ type: "interrupt" }]]);
      expect(screen.queryByText(/Stop could not be sent/)).toBeNull();
    });

    it("control: a clean turn after the wait shows no card and no failure", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => {
        const s = useStore.getState();
        s.apply({ type: "turn_ended", stop_reason: "done" });
        s.apply({ type: "turn_started" });
        s.apply({ type: "text", text: "ok" });
      });
      expect(screen.queryByRole("group")).toBeNull();
    });
  });

  it("B5: keeps the draft and shows send_failed when the prompt cannot be sent", async () => {
    client.send.mockReturnValueOnce(false);
    render(<Chat client={client} />, { wrapper });
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "keep me");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(useStore.getState().error).toBe("send_failed");
    expect(useStore.getState().messages).toEqual([]);
    expect(screen.getByRole("textbox")).toHaveValue("keep me");
    expect(screen.getByRole("alert")).toHaveTextContent(en["chat.send_failed"]);
    expect(screen.queryByText("That message was not sent. Try again.")).toBeNull();
  });

  it("Retry sends the refused message once more, clears the alert and empties the box (#467)", async () => {
    client.send.mockReturnValueOnce(false);
    render(<Chat client={client} />, { wrapper });
    await userEvent.type(screen.getByRole("textbox"), "keep me");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByRole("alert")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: en["chat.retry"] }));
    expect(client.send).toHaveBeenLastCalledWith({ type: "prompt", text: "keep me" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(useStore.getState().messages.map((m) => m.text)).toEqual(["keep me"]);
  });

  it("Retry that is refused again keeps the alert and the text", async () => {
    client.send.mockReturnValue(false);
    render(<Chat client={client} />, { wrapper });
    await userEvent.type(screen.getByRole("textbox"), "keep me");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await userEvent.click(screen.getByRole("button", { name: en["chat.retry"] }));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveValue("keep me");
    client.send.mockReturnValue(true);
  });

  it("the Retry alert survives a reconnect, and Retry waits for the composer's own guards (#467)", async () => {
    client.send.mockReturnValueOnce(false);
    render(<Chat client={client} />, { wrapper });
    await userEvent.type(screen.getByRole("textbox"), "keep me");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByRole("alert")).toBeVisible();
    // The socket drops and comes back: opening it clears the store's error, but the refused message is still held.
    act(() => { useStore.getState().setConnection("closed"); });
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("button", { name: en["chat.retry"] })).toBeDisabled(); // no open socket: the guard
    act(() => { useStore.getState().setConnection("open"); });
    expect(screen.getByRole("alert")).toBeVisible();
    // A turn running is a guard too (the composer's Send is held while it runs).
    act(() => { useStore.getState().apply({ type: "turn_started" }); });
    expect(screen.getByRole("button", { name: en["chat.retry"] })).toBeDisabled();
    act(() => { useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }); });
    const retry = screen.getByRole("button", { name: en["chat.retry"] });
    expect(retry).toBeEnabled();
    await userEvent.click(retry);
    expect(client.send).toHaveBeenLastCalledWith({ type: "prompt", text: "keep me" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Retry is held, like Send, in a task that was to ask before commands and cannot", async () => {
    client.send.mockReturnValueOnce(false);
    render(<Chat client={client} />, { wrapper });
    await userEvent.type(screen.getByRole("textbox"), "keep me");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByRole("button", { name: en["chat.retry"] })).toBeEnabled();
    act(() => { useStore.getState().apply({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", model: null, provider: "claude_code", confined: true, ask_unmet: true } as never); });
    expect(useStore.getState().taskInfo?.askUnmet).toBe(true);
    expect(screen.getByRole("button", { name: en["chat.retry"] })).toBeDisabled();
  });

  it("B6: shows interrupt_failed when the interrupt cannot be sent", async () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "turn_started" }));
    client.send.mockReturnValueOnce(false);
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(useStore.getState().error).toBe("interrupt_failed");
  });

  it("marks an incomplete reply and exposes a labelled log and composer", () => {
    render(<Chat client={client} />, { wrapper });
    act(() => {
      useStore.getState().apply({ type: "turn_started" });
      useStore.getState().apply({ type: "text", text: "part" });
      useStore.getState().setConnection("closed");
    });
    expect(screen.getByText("Reply may be incomplete.")).toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Conversation" })).toBeInTheDocument();
    expect(screen.getByLabelText("Message to chela")).toBe(screen.getByRole("textbox"));
  });

  it("announces completion politely once the turn ends", () => {
    render(<Chat client={client} />, { wrapper });
    const live = () => document.querySelector('[aria-live="polite"]');
    act(() => useStore.getState().apply({ type: "turn_started" }));
    expect(live()).toHaveTextContent("");
    act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "end_turn" }));
    expect(live()).toHaveTextContent("Reply finished.");
    act(() => useStore.getState().apply({ type: "turn_started" }));
    expect(live()).toHaveTextContent("");
  });

  describe("live region says how the reply ended", () => {
    const live = () => document.querySelector('[aria-live="polite"]');
    const ends: [string, (s: ReturnType<typeof useStore.getState>) => void, string][] = [
      ["E1", (s) => s.apply({ type: "turn_ended", stop_reason: "done" }), "Reply finished."],
      ["E3", (s) => s.apply({ type: "turn_ended", stop_reason: "interrupted" }), "Reply interrupted."],
      ["E6", (s) => s.apply({ type: "agent_stopped", reason: "chela_ended" }), "Reply interrupted."],
      ["E7", (s) => s.apply({ type: "error", code: "events_lost" }), "Reply interrupted."],
      ["E8", (s) => s.setConnection("closed"), "Reply interrupted."],
    ];
    it.each(ends)("%s", (_id, end, text) => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().apply({ type: "turn_started" }));
      expect(live()).toHaveTextContent("");
      act(() => end(useStore.getState()));
      expect(live()).toHaveTextContent(text);
    });

    const emptyEnds: [string, (s: ReturnType<typeof useStore.getState>) => void][] = [
      ["interrupted", (s) => s.apply({ type: "turn_ended", stop_reason: "interrupted" })],
      ["agent_stopped", (s) => s.apply({ type: "agent_stopped", reason: "chela_ended" })],
      ["events_lost", (s) => s.apply({ type: "error", code: "events_lost" })],
      ["socket drop", (s) => s.setConnection("closed")],
    ];
    it.each(emptyEnds)("E11: a %s before any text leaves a visible interrupted reply", (_id, end) => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().apply({ type: "turn_started" }));
      act(() => end(useStore.getState()));
      expect(screen.getByText("No reply \u2014 interrupted before any text.")).toBeInTheDocument();
      expect(live()).toHaveTextContent("Reply interrupted.");
    });

    it("E12: a clean end with no text shows no empty bubble", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().apply({ type: "turn_started" }));
      act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }));
      expect(screen.queryByText(/No reply/)).toBeNull();
      expect(screen.queryByText("Reply may be incomplete.")).toBeNull();
      expect(live()).toHaveTextContent("Reply finished.");
    });

    it("E9: an end while idle announces nothing", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().setConnection("closed"));
      act(() => useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" }));
      expect(live()).toHaveTextContent("");
    });

    it("says the stop could not be sent in its own words", async () => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().apply({ type: "turn_started" }));
      client.send.mockReturnValueOnce(false);
      await userEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(useStore.getState().error).toBe("interrupt_failed");
      expect(screen.getByText("Stop could not be sent. The agent may still be working.")).toBeInTheDocument();
    });

    it("explains events_lost in plain words", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().apply({ type: "error", code: "events_lost" }));
      expect(screen.getByText("Some updates were missed.")).toBeInTheDocument();
    });
  });

  describe("failed turns (#184)", () => {
    const live = () => document.querySelector('[aria-live="polite"]');
    const log = () => within(screen.getByRole("log"));
    // The announcement is the card's title (`err.<reason>.title`); the visible card is built from `err.*` (EN, TH).
    const copy = {
      model_unavailable: ["This AI model isn't available on your account.", "This AI model isn't available", "A task keeps its model, so this task can't switch to another one.",
        "บัญชีของคุณใช้โมเดล AI นี้ไม่ได้", "ใช้โมเดล AI นี้ไม่ได้", "แต่ละงานใช้โมเดลเดิมตลอด งานนี้จึงเปลี่ยนไปใช้โมเดลอื่นไม่ได้"],
      sign_in_required: ["You need to sign in again.", "You need to sign in again", "Sign in to this AI service again, then send your message again.",
        "ต้องเข้าสู่ระบบอีกครั้ง", "ต้องเข้าสู่ระบบอีกครั้ง", "เข้าสู่ระบบบริการ AI นี้อีกครั้ง แล้วส่งข้อความอีกครั้ง"],
      usage_limit: ["You've reached your plan's usage limit for now.", "You've reached your usage limit", "Send your message again later.",
        "ใช้งานครบโควตาของแพ็กเกจแล้วในตอนนี้", "ใช้งานครบโควตาแล้ว", "ส่งข้อความอีกครั้งภายหลัง"],
      commands_blocked: ["chela can't run commands on this computer, so it stopped this reply.", "chela can't run commands here", "You can still ask questions, get code explained, or have chela read files in your project folder.",
        "chela รันคำสั่งบนเครื่องนี้ไม่ได้ จึงหยุดคำตอบนี้", "งานนี้รันคำสั่งไม่ได้", "คุณยังถามคำถาม ให้อธิบายโค้ด หรือให้ chela อ่านไฟล์ในโฟลเดอร์โปรเจกต์ได้"],
      unknown: ["Something went wrong, so chela stopped this reply.", "Something went wrong", "Send your message again. If it keeps happening, close this task and start a new one.",
        "เกิดข้อผิดพลาด chela จึงหยุดคำตอบนี้", "เกิดข้อผิดพลาดบางอย่าง", "ส่งข้อความอีกครั้ง ถ้ายังเกิดซ้ำ ให้ปิดงานนี้แล้วเริ่มงานใหม่"],
    } as const;
    const reasons = Object.keys(copy) as (keyof typeof copy)[];
    const failTurn = (receive: (frame: object) => void, frame: object) => {
      receive({ type: "turn_started" });
      receive(frame);
      receive({ type: "turn_ended", stop_reason: "error" });
    };

    it.each(reasons)("EN %s: fixed message + hint, announced, never interrupted wording, no Activity", (reason) => {
      const { managed, receive } = managedChat();
      failTurn(receive, { type: "turn_failed", reason });
      const [, title, fix] = copy[reason];
      const card = within(log().getByRole("region", { name: title }));
      expect(card.getByText("What happened")).toBeInTheDocument();
      expect(card.getByText("Why")).toBeInTheDocument();
      expect(card.getByText("How to fix")).toBeInTheDocument();
      expect(card.getByText(fix)).toBeInTheDocument();
      expect(log().queryByText(/No reply|Reply may be incomplete/)).toBeNull();
      expect(live()).toHaveTextContent(title);
      expect(live()).not.toHaveTextContent("Reply interrupted.");
      expect(useStore.getState().activity).toEqual([]);
      expect(screen.queryByText(/Connected/)).toBeNull();
      managed.close();
    });

    it.each(reasons)("TH %s: Thai message + hint", async (reason) => {
      await i18n.changeLanguage("th");
      const { managed, receive } = managedChat();
      failTurn(receive, { type: "turn_failed", reason });
      const [, , , , title, fix] = copy[reason];
      const card = within(log().getByRole("region", { name: title }));
      expect(card.getByText("เกิดอะไรขึ้น")).toBeInTheDocument();
      expect(card.getByText(fix)).toBeInTheDocument();
      expect(live()).toHaveTextContent(title);
      managed.close();
    });

    it("#21: diagnostic text riding on the frame never reaches the UI; an unknown reason shows the unknown copy", () => {
      const { managed, receive } = managedChat();
      failTurn(receive, {
        type: "turn_failed",
        reason: "future_reason",
        message: "codex returned 401 SYNTHETIC_TOKEN /Users/someone",
        detail: "https://example.invalid",
      });
      expect(log().getByRole("region", { name: copy.unknown[1] })).toBeInTheDocument();
      for (const marker of ["SYNTHETIC_TOKEN", "/Users/someone", "example.invalid", "401"]) {
        expect(document.body.textContent).not.toContain(marker);
      }
      expect(useStore.getState().error).toBeNull();
      managed.close();
    });

    it("control: an older bridge (no turn_failed) still shows the interrupted copy", () => {
      const { managed, receive } = managedChat();
      receive({ type: "turn_started" });
      receive({ type: "turn_ended", stop_reason: "error" });
      expect(screen.getByText("No reply \u2014 interrupted before any text.")).toBeInTheDocument();
      expect(live()).toHaveTextContent("Reply interrupted.");
      managed.close();
    });

    it("control: Stop still shows the interrupted copy", () => {
      const { managed, receive } = managedChat();
      receive({ type: "turn_started" });
      receive({ type: "turn_ended", stop_reason: "interrupted" });
      expect(screen.getByText("No reply \u2014 interrupted before any text.")).toBeInTheDocument();
      expect(live()).toHaveTextContent("Reply interrupted.");
      managed.close();
    });
  });

  describe("restyled thread and composer", () => {
    it("greets an empty conversation with a heading that leaves once a message arrives", () => {
      render(<Chat client={client} />, { wrapper });
      expect(screen.getByRole("heading", { name: "What can I help with today?" })).toBeVisible();
      act(() => { useStore.getState().addUser("hi"); });
      expect(screen.queryByRole("heading", { name: "What can I help with today?" })).toBeNull();
    });

    it("keeps who-said-what for screen readers on the right-aligned user bubble", async () => {
      render(<Chat client={client} />, { wrapper });
      act(() => {
        useStore.getState().addUser("hi");
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "text", text: "hello back" });
      });
      expect(screen.getByText("You")).toHaveClass("sr-only");
      expect(screen.getByText("hi")).toBeVisible();
      expect(await screen.findByText("hello back")).toBeVisible();
      expect(screen.getByText("chela", { selector: "p" })).not.toHaveClass("sr-only");
    });

    it("the round Send and Stop keep their text names", async () => {
      render(<Chat client={client} />, { wrapper });
      const send = screen.getByRole("button", { name: "Send" });
      expect(send.textContent?.trim()).toBe("Send");
      expect(send.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      act(() => useStore.getState().apply({ type: "turn_started" }));
      const stop = screen.getByRole("button", { name: "Stop" });
      expect(stop.textContent?.trim()).toBe("Stop");
      expect(stop.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      await act(() => i18n.changeLanguage("th"));
      expect(screen.getByRole("button", { name: "หยุด" })).toBeInTheDocument();
      act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }));
      expect(screen.getByRole("button", { name: "ส่ง" }).textContent?.trim()).toBe("ส่ง");
    });

    it("Send is the first button in the composer form", () => {
      render(<Chat client={client} />, { wrapper });
      expect(screen.getByRole("textbox").closest("form")!.querySelector("button"))
        .toBe(screen.getByRole("button", { name: "Send" }));
    });
  });
});

describe("find and copy", () => {
  const findField = () => screen.getByRole<HTMLInputElement>("searchbox", { name: en["find.input"] });
  const openFind = (key: KeyboardEventInit = { key: "f", metaKey: true }) => fireEvent.keyDown(document, key);
  const search = (value: string) => fireEvent.change(findField(), { target: { value } });
  const log = () => screen.getByRole("log");
  const active = () => log().querySelector("mark[data-active]");
  const announced = (text: string) => screen.getByText(text, { selector: '[aria-live="polite"]' });
  const feed = (text: string) => act(() => useStore.getState().apply({ type: "text", text }));
  const start = () => act(() => useStore.getState().apply({ type: "turn_started" }));
  const end = () => act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }));
  afterEach(() => vi.restoreAllMocks());

  it.each([{ key: "f", metaKey: true }, { key: "f", ctrlKey: true }, { key: "ด", code: "KeyF", metaKey: true }])(
    "opens and refocuses find using $key ($code)", (key) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(key.ctrlKey ? "Linux x86_64" : "MacIntel");
      render(<Chat client={client} />, { wrapper });
      expect(openFind(key)).toBe(false);
      expect(findField()).toHaveFocus();
      // Nothing typed yet: no "No matches", seen or announced (#368).
      expect(screen.queryByText(en["find.none"])).toBeNull();
      search("sample");
      screen.getByRole("textbox").focus();
      openFind();
      expect(findField()).toHaveFocus();
      expect(findField().selectionStart).toBe(0);
      expect(findField().selectionEnd).toBe("sample".length);
    },
  );

  it("says nothing before a query, then 'No matches' for a miss, and goes quiet again when cleared", () => {
    render(<Chat client={client} />, { wrapper });
    feed("some reply");
    openFind();
    const live = () => document.querySelector<HTMLElement>('[aria-live="polite"]')!;
    expect(screen.queryByText(en["find.none"])).toBeNull();
    expect(live()).toHaveTextContent("");
    search("zzz");
    expect(announced(en["find.none"])).toBeInTheDocument();
    search("   ");
    expect(screen.queryByText(en["find.none"])).toBeNull();
    expect(live()).toHaveTextContent("");
    search("zzz");
    search("");
    expect(screen.queryByText(en["find.none"])).toBeNull();
    expect(live()).toHaveTextContent("");
  });

  it("leaves Ctrl+F to the focused composer on macOS", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    render(<Chat client={client} />, { wrapper });
    const composer = screen.getByRole("textbox");
    composer.focus();
    expect(fireEvent.keyDown(composer, { key: "f", code: "KeyF", ctrlKey: true })).toBe(true);
    expect(composer).toHaveFocus();
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
    expect(fireEvent.keyDown(composer, { key: "f", code: "KeyF", metaKey: true })).toBe(false);
    expect(findField()).toHaveFocus();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])("leaves composing Find and Escape keys alone (%o)", (ime) => {
    render(<Chat client={client} />, { wrapper });
    const composer = screen.getByRole("textbox");
    composer.focus();
    const shortcut = { key: "Process", code: "KeyF", metaKey: true, ...ime };
    expect(fireEvent.keyDown(composer, shortcut)).toBe(true);
    expect(composer).toHaveFocus();
    expect(screen.queryByRole("search")).not.toBeInTheDocument();

    openFind();
    const field = findField();
    expect(fireEvent.keyDown(field, { key: "Escape", ...ime })).toBe(true);
    expect(field).toHaveFocus();
    expect(findField()).toBe(field);
    composer.focus();
    expect(fireEvent.keyDown(composer, shortcut)).toBe(true);
    expect(composer).toHaveFocus();
  });

  it("ignores modified shortcuts, dialogs and the open palette", async () => {
    render(<PaletteProvider><Chat client={client} /><Palette /><GlobalShortcuts /></PaletteProvider>, { wrapper });
    for (const key of [{ key: "f" }, { key: "f", metaKey: true, altKey: true }, { key: "f", metaKey: true, shiftKey: true }]) {
      expect(fireEvent.keyDown(document, key)).toBe(true);
    }
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    try { expect(openFind()).toBe(true); } finally { dialog.remove(); }
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(await screen.findByRole("dialog")).toBeVisible();
    expect(openFind()).toBe(true);
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
  });

  it("navigates across messages in order, wraps, announces, and ignores IME Enter", async () => {
    useStore.getState().addUser("one MATCH");
    render(<Chat client={client} />, { wrapper });
    start();
    feed("two match three Match");
    openFind();
    search("match");
    expect(announced("1 of 3")).toBeInTheDocument();
    expect(active()).toHaveTextContent("MATCH");
    const field = findField();
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
    expect(announced("1 of 3")).toBeInTheDocument();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(announced("2 of 3")).toBeInTheDocument();
    expect(active()?.textContent).toBe("match");
    const next = screen.getByRole("button", { name: en["find.next"] });
    expect(next).toHaveAttribute("aria-controls", log().id);
    fireEvent.click(next);
    expect(announced("3 of 3")).toBeInTheDocument();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(announced("1 of 3")).toBeInTheDocument();
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(announced("3 of 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en["find.prev"] }));
    expect(announced("2 of 3")).toBeInTheDocument();
  });

  it("scrolls the only hit into view again for Enter, Next, and a query edit at the same offset", () => {
    const scroll = vi.fn();
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
    try {
      render(<Chat client={client} />, { wrapper });
      feed("only match");
      openFind();
      search("match");
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.contexts[0]).toBe(active());
      fireEvent.keyDown(findField(), { key: "Enter" });
      expect(scroll).toHaveBeenCalledTimes(2);
      expect(scroll.mock.contexts[1]).toBe(active());
      fireEvent.click(screen.getByRole("button", { name: en["find.next"] }));
      expect(scroll).toHaveBeenCalledTimes(3);
      expect(scroll.mock.contexts[2]).toBe(active());
      search("mat");
      expect(scroll).toHaveBeenCalledTimes(4);
      expect(scroll.mock.contexts[3]).toBe(active());
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it("closes with Escape or Close and returns focus without stopping the running reply", () => {
    render(<Chat client={client} />, { wrapper });
    start();
    openFind();
    fireEvent.keyDown(findField(), { key: "Escape" });
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveFocus();
    expect(client.send).not.toHaveBeenCalled();
    expect(useStore.getState().running).toBe(true);
    openFind();
    fireEvent.click(screen.getByRole("button", { name: en["find.close"] }));
    expect(screen.getByRole("textbox")).toHaveFocus();
  });

  it("retains the active match and composer focus when a chunk adds matches, then clamps if it disappears", async () => {
    render(<Chat client={client} />, { wrapper });
    start();
    feed("ONE one");
    openFind();
    search("one");
    fireEvent.keyDown(findField(), { key: "Enter" });
    screen.getByRole("textbox").focus();
    feed(" One");
    expect(await screen.findByText("2 of 3", { selector: '[aria-live="polite"]' })).toBeInTheDocument();
    expect(active()?.textContent).toBe("one");
    expect(screen.getByRole("textbox")).toHaveFocus();
    act(() => useStore.setState((state) => ({ messages: state.messages.map((message) => ({ ...message, text: "ONE" })) })));
    expect(await screen.findByText("1 of 1", { selector: '[aria-live="polite"]' })).toBeInTheDocument();
    expect(active()?.textContent).toBe("ONE");
    feed(" one");
    expect(await screen.findByText("1 of 2", { selector: '[aria-live="polite"]' })).toBeInTheDocument();
    expect(active()?.textContent).toBe("ONE");
    act(() => useStore.setState({ messages: [] }));
    expect(announced("No matches")).toBeInTheDocument();
  });

  it("finds one match across Markdown formatting and ignores invisible punctuation", () => {
    render(<Chat client={client} />, { wrapper });
    feed("**bo**ld\n\n| head |\n| --- |\n| cell |");
    openFind();
    search("bold");
    expect(announced("1 of 1")).toBeInTheDocument();
    expect([...log().querySelectorAll("mark[data-active]")].map((mark) => mark.textContent)).toEqual(["bo", "ld"]);
    for (const syntax of ["**", "| ---"]) {
      search(syntax);
      expect(announced(en["find.none"])).toBeInTheDocument();
      expect(log().querySelector("mark")).toBeNull();
    }
  });

  it("coalesces streamed chunks and lexes the final text on turn end without losing the active match", () => {
    const lex = vi.spyOn(Lexer.prototype, "lex");
    render(<Chat client={client} />, { wrapper });
    start();
    const first = "| name |\n| --- |\n| MATCH |\n\n```ts\nmatch";
    feed(first);
    openFind();
    search("match");
    expect(announced("1 of 2")).toBeInTheDocument();
    expect(active()?.closest("td")).not.toBeNull();
    fireEvent.keyDown(findField(), { key: "Enter" });
    expect(active()?.closest("pre")).not.toBeNull();
    lex.mockClear();
    feed("\nMatch");
    feed("\n```");
    expect(lex).not.toHaveBeenCalled();
    expect(announced("2 of 2")).toBeInTheDocument();
    end();
    expect(lex).toHaveBeenCalledExactlyOnceWith(`${first}\nMatch\n\`\`\``);
    expect(announced("2 of 3")).toBeInTheDocument();
    expect(active()?.textContent).toBe("match");
    expect(active()?.closest("pre")).not.toBeNull();
  });

  it.each([true, false])("only returns focus from a removed Markdown control (inside: %s)", async (inside) => {
    const user = userEvent.setup();
    render(<Chat client={client} />, { wrapper });
    start();
    feed("```ts\nfixture\n```");
    end();
    screen.getByRole("button", { name: en["copy.code_label"] }).focus();
    if (!inside) screen.getByRole("textbox").focus();
    feed("x".repeat(MD_MAX_CHARS));
    expect(screen.queryByRole("button", { name: en["copy.code_label"] })).toBeNull();
    expect(inside ? log() : screen.getByRole("textbox")).toHaveFocus();
    start();
    await user.keyboard("{Escape}");
    expect(client.send).not.toHaveBeenCalled();
    expect(useStore.getState().running).toBe(true);
  });

  it("uses identical active and inactive Find marks in plain text and Markdown", () => {
    useStore.getState().addUser("match");
    render(<Chat client={client} />, { wrapper });
    feed("**match**");
    openFind();
    search("match");
    const marks = [...log().querySelectorAll("mark")];
    expect(marks).toHaveLength(2);
    const [plain, markdown] = marks;
    expect(plain).toHaveClass("bg-warn/30 text-fg outline outline-2 outline-ring");
    expect(markdown).toHaveClass("bg-warn/30 text-fg");
    const activeClass = plain!.className;
    const inactiveClass = markdown!.className;
    fireEvent.keyDown(findField(), { key: "Enter" });
    expect(markdown!.className).toBe(activeClass);
    expect(plain!.className).toBe(inactiveClass);
  });

  it("keeps user Markdown literal and copies code and reply source separately", async () => {
    userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    useStore.getState().addUser("**plain user text**");
    render(<Chat client={client} />, { wrapper });
    const source = "**formatted**\n\n```ts\n  code\t \n```";
    feed(source);
    expect(screen.getByText("**plain user text**")).toBeVisible();
    expect(screen.getByText("formatted").tagName).toBe("STRONG");
    fireEvent.click(screen.getByRole("button", { name: en["copy.code_label"] }));
    expect(await screen.findByText(en["copy.copied"], { selector: '[role="status"]' })).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: en["copy.reply_label"] })); });
    expect(write.mock.calls).toEqual([["  code\t "], [source]]);
  });

  it("highlights literal text without creating elements, and copies the latest whole reply exactly", async () => {
    vi.useFakeTimers();
    userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    useStore.getState().addUser("not copied");
    render(<Chat client={client} />, { wrapper });
    start();
    const literal = "<img src=x> กี่\n  ";
    feed(literal);
    end();
    openFind();
    search("<img");
    expect(active()?.textContent).toBe("<img");
    expect(log().querySelector("img")).toBeNull();
    search("่");
    expect(active()?.textContent).toBe("กี่");
    const button = screen.getByRole("button", { name: en["copy.reply_label"] });
    feed("last chunk\n");
    await act(async () => { fireEvent.click(button); });
    expect(write).toHaveBeenCalledExactlyOnceWith(`${literal}last chunk\n`);
    expect(screen.getByText(en["copy.copied"], { selector: '[role="status"]' })).toBeVisible();
    expect(button).toHaveAccessibleName(en["copy.copied"]);
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.queryByText(en["copy.copied"])).not.toBeInTheDocument();
    expect(button).toHaveAccessibleName(en["copy.reply_label"]);
  });

  it("shows clipboard failure without logging reply text or the error", async () => {
    userEvent.setup();
    const reply = "synthetic reply";
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error(reply));
    const error = vi.spyOn(console, "error");
    render(<Chat client={client} />, { wrapper });
    feed(reply);
    fireEvent.click(screen.getByRole("button", { name: en["copy.reply_label"] }));
    expect(await screen.findByText(en["copy.failed"], { selector: '[role="status"]' })).toBeVisible();
    expect(error).not.toHaveBeenCalled();
  });

  it("does not show stale feedback from an earlier clipboard attempt", async () => {
    userEvent.setup();
    let finish!: () => void;
    vi.spyOn(navigator.clipboard, "writeText")
      .mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("denied"));
    render(<Chat client={client} />, { wrapper });
    feed("sample reply");
    const button = screen.getByRole("button", { name: en["copy.reply_label"] });
    fireEvent.click(button);
    fireEvent.click(button);
    const status = await screen.findByText(en["copy.failed"], { selector: '[role="status"]' });
    await act(async () => { finish(); });
    expect(status).toHaveTextContent(en["copy.failed"]);
    expect(button).toHaveAccessibleName(en["copy.reply_label"]);
  });

  it("keeps the shared toast for the latest Copy click across replies", async () => {
    vi.useFakeTimers();
    userEvent.setup();
    let rejectFirst!: (error: Error) => void;
    let rejectSecond!: (error: Error) => void;
    vi.spyOn(navigator.clipboard, "writeText")
      .mockReturnValueOnce(new Promise<void>((_, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(new Promise<void>((_, reject) => { rejectSecond = reject; }));
    render(<Chat client={client} />, { wrapper });
    feed("first reply");
    act(() => useStore.getState().addUser("next prompt"));
    start();
    feed("second reply");
    end();
    const [first, second] = screen.getAllByRole("button", { name: en["copy.reply_label"] });
    if (!first || !second) throw new Error("Expected two reply Copy buttons");
    fireEvent.click(first);
    await act(async () => { fireEvent.click(second); });
    const toast = screen.getByText(en["copy.copied"], { selector: '[role="status"]' });
    expect(second).toHaveAccessibleName(en["copy.copied"]);
    await act(async () => { rejectFirst(new Error("denied")); });
    expect(toast).toHaveTextContent(en["copy.copied"]);
    expect(first).toHaveAccessibleName(en["copy.reply_label"]);
    fireEvent.click(second);
    await act(async () => { rejectSecond(new Error("denied")); });
    expect(toast).toHaveTextContent(en["copy.failed"]);
  });

  it("closes safely when the composer is disabled", () => {
    render(<Chat client={client} interactive={false} />, { wrapper });
    openFind();
    fireEvent.keyDown(findField(), { key: "Escape" });
    expect(log()).toHaveFocus();
  });
});

describe("a11y structure (item 6b)", () => {
  it("keeps the status region mounted while empty, then fills it (F7)", () => {
    render(<Chat client={client} />, { wrapper });
    const candidates = screen.getAllByRole("status").filter((el) => el.textContent === "");
    act(() => useStore.getState().setConnection("closed"));
    expect(candidates).toContain(screen.getByText(en["status.reconnecting"]).closest('[role="status"]'));
  });

  it("an older bridge's raw chela error code is never rendered (#200)", async () => {
    render(<Chat client={client} />, { wrapper });
    const frame = parseEvent('{"type":"error","code":"ac21_marker"}');
    expect(frame).toEqual({ type: "error", code: "unknown" });
    act(() => useStore.getState().apply(frame!));
    expect(screen.getByText("Something went wrong (unknown).")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("ac21_marker");
    act(() => useStore.getState().apply(parseEvent('{"type":"error","code":"provider_auth"}')!));
    expect(screen.getByText("Something went wrong (provider_auth).")).toBeInTheDocument();
  });

  it("stopped shows fixed localised copy and never the bridge's raw reason (F9)", async () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "agent_stopped", reason: "write_failed" }));
    expect(screen.getByRole("alert")).toHaveTextContent("chela stopped.");
    expect(screen.getByRole("alert")).not.toHaveTextContent(/write_failed/);
    await act(() => i18n.changeLanguage("th"));
    expect(screen.getByRole("alert")).toHaveTextContent("chela หยุดทำงานแล้ว");
    expect(screen.getByRole("alert")).not.toHaveTextContent(/write_failed/);
  });
});
