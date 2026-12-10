import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { connect } from "../bridge/client";
import { createTaskStore } from "../bridge/store";
import { Chat } from "./Chat";
import { parseEvent } from "../protocol";
import { TaskOwner } from "../bridge/owner";

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;

const client = { send: vi.fn(() => true), retry: vi.fn() };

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
  it("keeps a managed draft exceeding the Bridge byte limit without sending it", async () => {
    const { managed, socket } = managedChat();
    const draft = "ก".repeat(21_846);
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: draft } });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(socket.send.mock.calls.length).toBe(0);
    expect(screen.getByText("This prompt exceeds the Bridge limit of 64 KiB.")).toHaveAttribute("role", "status");
    await waitFor(() => expect((composer as HTMLTextAreaElement).value.length).toBe(draft.length));
    expect(useStore.getState().messages).toHaveLength(0);
    managed.close();
  });

  it("keeps the racing managed prompt visibly uncertain after older output and terminal close", async () => {
    const { managed, socket, receive } = managedChat();
    await userEvent.type(screen.getByRole("textbox"), "keep this prompt");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByText("Waiting for Bridge queue confirmation.")).toBeVisible();
    receive({ type: "turn_started" });
    receive({ type: "text", text: "Earlier reply" });
    receive({ type: "turn_ended", stop_reason: "done" });
    expect(screen.getByText("Waiting for Bridge queue confirmation.")).toBeVisible();
    act(() => socket.onclose({ code: 4001 }));
    expect(screen.getByText("Bridge queue outcome unknown. Copy this prompt to keep it.")).toBeVisible();
    expect(screen.getByText("keep this prompt")).toBeVisible();
    expect(screen.getByText("Earlier reply")).toBeVisible();
    expect(socket.send).toHaveBeenCalledTimes(1);
    managed.close();
  });

  it("retains a matching managed queue receipt across terminal close", async () => {
    const { managed, socket, receive } = managedChat();
    await userEvent.type(screen.getByRole("textbox"), "accepted prompt");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    const prompt = JSON.parse(socket.send.mock.calls[0]![0]);
    expect(prompt).toEqual({ type: "managed_prompt", id: 1, text: "accepted prompt" });
    await userEvent.type(screen.getByRole("textbox"), "next draft");
    expect(screen.getByRole("textbox")).toHaveValue("next draft");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    receive({ type: "managed_prompt_queued", id: prompt.id + 1 });
    expect(screen.getByText("Waiting for Bridge queue confirmation.")).toBeVisible();
    receive({ type: "managed_prompt_queued", id: prompt.id });
    act(() => socket.onclose({ code: 4001 }));
    expect(screen.getByText("Queued by Bridge.")).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveValue("next draft");
    expect(screen.queryByText(/outcome unknown/)).not.toBeInTheDocument();
    managed.close();
  });

  it("shows thinking… with elapsed seconds while a turn runs with no text, then the text", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "turn_started" }, Date.now()));
    expect(screen.getByText("thinking…").closest("p")).toHaveTextContent("thinking… 0s");
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText("thinking…").closest("p")).toHaveTextContent("thinking… 3s");
  });

  it("replaces thinking… with the streamed text", async () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "turn_started" }));
    expect(screen.getByText("thinking…").closest('[role="status"]')).toBeInTheDocument();
    act(() => useStore.getState().apply({ type: "text", text: "Hello there" }));
    expect(await screen.findByText("Hello there")).toBeInTheDocument();
    expect(screen.queryByText(/thinking…/)).toBeNull();
  });

  it("renders the thinking line in Thai too", async () => {
    await i18n.changeLanguage("th");
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "turn_started" }));
    expect(screen.getByText("กำลังคิด…").closest('[role="status"]')).toBeInTheDocument();
    expect(screen.getByText("กำลังคิด…").closest("p")).toHaveTextContent("กำลังคิด… 0 วินาที");
  });

  it("sends a typed prompt as a prompt command and records it", async () => {
    render(<Chat client={client} />, { wrapper });
    await userEvent.type(screen.getByRole("textbox"), "list files");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(client.send).toHaveBeenCalledWith({ type: "prompt", text: "list files" });
    expect(useStore.getState().messages.map((m) => m.text)).toEqual(["list files"]);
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

  it("shows the stopped notice and no restart control (I-L)", () => {
    render(<Chat client={client} />, { wrapper });
    act(() => useStore.getState().apply({ type: "agent_stopped", reason: "write_failed" }));
    expect(screen.getByRole("alert")).toHaveTextContent("chela stopped.");
    expect(screen.getByRole("alert")).toHaveTextContent("Restart chela-app to continue.");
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
    expect(screen.getByText("Connection lost. Trying again…")).toBeInTheDocument();
  });

  it("offers an accessible retry once failed, keeps the conversation and calls retry", async () => {
    useStore.getState().addUser("kept");
    render(<Chat client={client} />, { wrapper });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    act(() => useStore.getState().setConnection("failed"));
    expect(screen.getByRole("status")).toHaveTextContent("Could not connect to chela.");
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

  describe("Connected feedback", () => {
    it("shows Connected only for an open, error-free connection, in English and Thai", async () => {
      render(<Chat client={client} />, { wrapper });
      expect(screen.getByText("Connected")).toBeInTheDocument();
      await act(() => i18n.changeLanguage("th"));
      expect(screen.getByText("เชื่อมต่อแล้ว")).toBeInTheDocument();
    });

    it("hides the check mark from assistive technology so it is not read as 'check mark Connected' (F5)", () => {
      render(<Chat client={client} />, { wrapper });
      const mark = screen.getByText("✓");
      expect(mark).toHaveAttribute("aria-hidden", "true");
      expect(mark.parentElement).toHaveTextContent("✓ Connected");
    });

    it("never shows while connecting, reconnecting or failed (their own text stays)", () => {
      render(<Chat client={client} />, { wrapper });
      for (const c of ["connecting", "closed", "failed"] as const) {
        act(() => useStore.getState().setConnection(c));
        expect(screen.queryByText(/Connected/)).toBeNull();
      }
      expect(screen.getByRole("status")).toHaveTextContent("Could not connect to chela.");
    });

    it("yields to an error on an open socket and returns when the error clears", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().fail("send_failed"));
      expect(screen.queryByText(/Connected/)).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent("That message was not sent.");
      act(() => useStore.getState().addUser("again"));
      expect(screen.getByText("Connected")).toBeInTheDocument();
    });

    it("never hides or replaces a stopped agent", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" }));
      expect(screen.queryByText(/Connected/)).toBeNull();
      expect(screen.getByText("chela stopped.")).toBeInTheDocument();
    });

    it("is independent of the approval-wait line: both show together", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => {
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "approval_asked", id: "a1", nonce: "n1", tool: "t", action: "x", reason: "r" });
      });
      expect(screen.getByText("Connected")).toBeInTheDocument();
      expect(screen.getByText(/Waiting for approval in chela/)).toBeInTheDocument();
    });
  });

  describe("recovered approval status", () => {
    const WAIT = /Waiting for approval in chela\./;
    const status = (waiting: boolean) => act(() => useStore.getState().apply({ type: "approval_status", waiting }));

    it("shows the wait from the bridge's status alone, with no turn, no message and no control", () => {
      render(<Chat client={client} />, { wrapper });
      status(true);
      expect(screen.getByText(WAIT)).toBeInTheDocument();
      expect(useStore.getState().running).toBe(false);
      expect(useStore.getState().messages).toEqual([]);
      expect(screen.queryByRole("button", { name: /approve|allow|deny/i })).toBeNull();
      status(false);
      expect(screen.queryByText(WAIT)).toBeNull();
    });

    it("is the only source once received: a live ask cannot show it, a live resolve cannot hide it", () => {
      render(<Chat client={client} />, { wrapper });
      status(false);
      act(() => {
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "approval_asked", id: "a", nonce: "n1", tool: "t", action: "x", reason: "r" });
      });
      expect(screen.queryByText(WAIT)).toBeNull();
      status(true);
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "reject", error: null }));
      expect(screen.getByText(WAIT)).toBeInTheDocument();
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
      expect(screen.getByText(/รออนุมัติใน chela/)).toBeInTheDocument();
    });
  });

  describe("passive approval wait", () => {
    const WAIT = /Waiting for approval in chela\./;
    const startAndAsk = () =>
      act(() => {
        const s = useStore.getState();
        s.apply({ type: "turn_started" });
        s.apply({ type: "approval_asked", id: "secret-id", nonce: "n1", tool: "secret-tool", action: "secret-action", reason: "secret-reason" });
      });

    it("shows a localized wait with no ids, fields or approve control, and clears on the matching resolution", () => {
      render(<Chat client={client} />, { wrapper });
      expect(screen.queryByText(WAIT)).toBeNull();
      startAndAsk();
      expect(screen.getByText(WAIT)).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("secret");
      expect(screen.queryByRole("button", { name: /approve|allow|deny/i })).toBeNull();
      act(() => useStore.getState().apply({ type: "approval_resolved", id: "secret-id", decision: "allow", error: null }));
      expect(screen.queryByText(WAIT)).toBeNull();
    });

    it("is Thai when the language is Thai", async () => {
      await i18n.changeLanguage("th");
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      expect(screen.getByText(/รออนุมัติใน chela/)).toBeInTheDocument();
    });

    it("stays visible next to a later non-fatal error, in its own status line", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => useStore.getState().apply({ type: "error", code: "input_rejected" }));
      expect(screen.getByText(WAIT)).toBeInTheDocument();
      expect(screen.getByText(/input_rejected/)).toBeInTheDocument();
      expect(screen.getByText(WAIT).closest("p")).not.toBe(screen.getByText(/input_rejected/).closest("p"));
    });

    it("stays visible when the error came first and the ask second", () => {
      render(<Chat client={client} />, { wrapper });
      act(() => {
        useStore.getState().apply({ type: "turn_started" });
        useStore.getState().apply({ type: "error", code: "input_rejected" });
      });
      expect(screen.queryByText(WAIT)).toBeNull();
      act(() => useStore.getState().apply({ type: "approval_asked", id: "a", nonce: "n1", tool: "t", action: "x", reason: "r" }));
      expect(screen.getByText(WAIT)).toBeInTheDocument();
      expect(screen.getByText(/input_rejected/)).toBeInTheDocument();
    });

    it("keeps the wait and shows the localized failure when Stop cannot be sent, with no approval command", async () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      client.send.mockReturnValueOnce(false);
      await userEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(client.send).toHaveBeenCalledTimes(1);
      expect(client.send).toHaveBeenCalledWith({ type: "interrupt" });
      expect(screen.getByText(WAIT)).toBeInTheDocument();
      expect(screen.getByText(/Stop could not be sent/)).toBeInTheDocument();
    });

    it("control: a healthy Stop sends only interrupt and leaves no failure", async () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      await userEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(client.send.mock.calls).toEqual([[{ type: "interrupt" }]]);
      expect(screen.queryByText(/Stop could not be sent/)).toBeNull();
    });

    it("control: a clean turn after the wait shows no wait and no failure", () => {
      render(<Chat client={client} />, { wrapper });
      startAndAsk();
      act(() => {
        const s = useStore.getState();
        s.apply({ type: "turn_ended", stop_reason: "done" });
        s.apply({ type: "turn_started" });
        s.apply({ type: "text", text: "ok" });
      });
      expect(screen.queryByText(WAIT)).toBeNull();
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
    expect(screen.getByText("That message was not sent. Try again.")).toBeInTheDocument();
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
      expect(screen.getByText(/Connected/)).toBeInTheDocument();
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

describe("a11y structure (item 6b)", () => {
  it("hides the check mark from assistive tech (F5)", () => {
    render(<Chat client={client} />, { wrapper });
    expect(screen.getByText("✓")).toHaveAttribute("aria-hidden", "true");
  });

  it("keeps the status region mounted while empty, then fills it (F7)", () => {
    render(<Chat client={client} />, { wrapper });
    const region = () => screen.getAllByRole("status").find((el) => el.tagName === "P" && el.textContent !== "Connected")!;
    const before = region();
    expect(before).toHaveTextContent("");
    act(() => useStore.getState().setConnection("closed"));
    expect(region()).toBe(before);
    expect(before).not.toHaveTextContent("");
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
