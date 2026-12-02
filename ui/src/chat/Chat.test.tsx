import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useStore } from "../bridge/store";
import { Chat } from "./Chat";

const client = { send: vi.fn(() => true) };

beforeEach(async () => {
  await i18n.changeLanguage("en");
  client.send.mockClear();
  useStore.setState(useStore.getInitialState(), true);
  useStore.getState().setConnection("open");
});
afterEach(() => vi.useRealTimers());

describe("Chat", () => {
  it("shows thinking… with elapsed seconds while a turn runs with no text, then the text", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    render(<Chat client={client} />);
    act(() => useStore.getState().apply({ type: "turn_started" }, Date.now()));
    expect(screen.getByRole("status")).toHaveTextContent("thinking… 0s");
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("thinking… 3s");
  });

  it("replaces thinking… with the streamed text", async () => {
    render(<Chat client={client} />);
    act(() => useStore.getState().apply({ type: "turn_started" }));
    expect(screen.getByRole("status")).toHaveTextContent("thinking…");
    act(() => useStore.getState().apply({ type: "text", text: "Hello there" }));
    expect(await screen.findByText("Hello there")).toBeInTheDocument();
    expect(screen.queryByText(/thinking…/)).toBeNull();
  });

  it("renders the thinking line in Thai too", async () => {
    await i18n.changeLanguage("th");
    render(<Chat client={client} />);
    act(() => useStore.getState().apply({ type: "turn_started" }));
    expect(screen.getByRole("status")).toHaveTextContent("กำลังคิด… 0 วินาที");
  });

  it("sends a typed prompt as a prompt command and records it", async () => {
    render(<Chat client={client} />);
    await userEvent.type(screen.getByRole("textbox"), "list files");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(client.send).toHaveBeenCalledWith({ type: "prompt", text: "list files" });
    expect(useStore.getState().messages.map((m) => m.text)).toEqual(["list files"]);
  });

  it("does not record a prompt that could not be sent", async () => {
    client.send.mockReturnValueOnce(false);
    render(<Chat client={client} />);
    await userEvent.type(screen.getByRole("textbox"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(useStore.getState().messages).toEqual([]);
  });

  it("offers Stop while running and sends interrupt", async () => {
    render(<Chat client={client} />);
    act(() => useStore.getState().apply({ type: "turn_started" }));
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(client.send).toHaveBeenCalledWith({ type: "interrupt" });
  });

  it("shows Agent stopped with the reason and no restart control (I-L)", () => {
    render(<Chat client={client} />);
    act(() => useStore.getState().apply({ type: "agent_stopped", reason: "could not write to chela" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Agent stopped — could not write to chela");
    expect(screen.queryByRole("button", { name: /restart/i })).toBeNull();
  });

  it("maps a refused command to plain text and an unknown code to a generic line", () => {
    render(<Chat client={client} />);
    act(() => useStore.getState().apply({ type: "error", code: "write_failed" }));
    expect(screen.getByText("chela could not be reached.")).toBeInTheDocument();
    act(() => useStore.getState().apply({ type: "error", code: "brand_new" }));
    expect(screen.getByText("Something went wrong (brand_new).")).toBeInTheDocument();
  });

  it("says when the connection is lost", () => {
    render(<Chat client={client} />);
    act(() => useStore.getState().setConnection("closed"));
    expect(screen.getByText("Connection lost. Trying again…")).toBeInTheDocument();
  });

  it("B5: keeps the draft and shows send_failed when the prompt cannot be sent", async () => {
    client.send.mockReturnValueOnce(false);
    render(<Chat client={client} />);
    const box = screen.getByRole("textbox");
    await userEvent.type(box, "keep me");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(useStore.getState().error).toBe("send_failed");
    expect(useStore.getState().messages).toEqual([]);
    expect(screen.getByRole("textbox")).toHaveValue("keep me");
    expect(screen.getByText("That message was not sent. Try again.")).toBeInTheDocument();
  });

  it("B6: shows send_failed when the interrupt cannot be sent", async () => {
    render(<Chat client={client} />);
    act(() => useStore.getState().apply({ type: "turn_started" }));
    client.send.mockReturnValueOnce(false);
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(useStore.getState().error).toBe("send_failed");
  });

  it("marks an incomplete reply and exposes a labelled log and composer", () => {
    render(<Chat client={client} />);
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
    render(<Chat client={client} />);
    const live = () => document.querySelector('[aria-live="polite"]');
    act(() => useStore.getState().apply({ type: "turn_started" }));
    expect(live()).toHaveTextContent("");
    act(() => useStore.getState().apply({ type: "turn_ended", stop_reason: "end_turn" }));
    expect(live()).toHaveTextContent("Reply finished.");
    act(() => useStore.getState().apply({ type: "turn_started" }));
    expect(live()).toHaveTextContent("");
  });
});
