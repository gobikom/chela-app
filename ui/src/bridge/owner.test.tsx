import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import "../i18n";
import { Chat } from "../chat/Chat";
import { Workspace } from "../layout/Workspace";
import { connect, type Client } from "./client";
import { TaskOwner, useOwner } from "./owner";
import { createTaskStore, type TaskStore } from "./store";

class FakeSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((m: { data: unknown }) => void) | null = null;
  sent: string[] = [];
  send(data: string) { this.sent.push(data); }
  close() { this.onclose?.(); }
  frame(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

/** One owner: its own store, its own client over its own fake socket. */
function owner() {
  const store = createTaskStore();
  const sockets: FakeSocket[] = [];
  const client = connect({ store, token: "t", socket: () => { const s = new FakeSocket(); sockets.push(s); return s as unknown as WebSocket; }, delay: () => 100 });
  const socket = sockets[0]!;
  act(() => socket.onopen?.());
  return { store, client, socket };
}

type Owner = ReturnType<typeof owner>;
type Sendable = Pick<Client, "send" | "retry">;

function mount(a: { store: TaskStore; client: Sendable }, b: { store: TaskStore; client: Sendable }) {
  const pane = (name: string, o: { store: TaskStore; client: Sendable }) => (
    <section aria-label={name}>
      <TaskOwner store={o.store}>
        <Chat client={o.client} />
        <Workspace />
      </TaskOwner>
    </section>
  );
  render(<>{pane("A", a)}{pane("B", b)}</>);
  return { A: within(screen.getByRole("region", { name: "A" })), B: within(screen.getByRole("region", { name: "B" })) };
}

/** True when a frame sent to owner `a` shows up anywhere in owner `b`. */
function leaks(a: Owner, b: Owner) {
  act(() => a.socket.frame({ type: "text", text: "only-a" }));
  act(() => a.socket.frame({ type: "activity", category: "upstream_warning" }));
  return b.store.getState().messages.some((m) => m.text.includes("only-a")) || b.store.getState().activity.length > 0;
}

describe("two mounted owners", () => {
  it("keep drafts, history, Activity and ids apart under interleaved frames", async () => {
    const a = owner(), b = owner();
    const view = mount(a, b);
    await userEvent.type(view.A.getByRole("textbox"), "draft for A");
    await userEvent.type(view.B.getByRole("textbox"), "draft for B");
    expect(view.A.getByRole("textbox")).toHaveValue("draft for A");
    expect(view.B.getByRole("textbox")).toHaveValue("draft for B");

    act(() => { a.socket.frame({ type: "turn_started" }); b.socket.frame({ type: "turn_started" }); });
    act(() => { a.socket.frame({ type: "text", text: "alpha" }); b.socket.frame({ type: "text", text: "bravo" }); });
    act(() => { a.socket.frame({ type: "activity", category: "upstream_warning" }); });
    act(() => { b.socket.frame({ type: "activity", category: "input_not_accepted" }); b.socket.frame({ type: "activity", category: "upstream_warning" }); });

    expect(await view.A.findByText("alpha")).toBeInTheDocument();
    expect(view.A.queryByText("bravo")).toBeNull();
    expect(await view.B.findByText("bravo")).toBeInTheDocument();
    expect(view.B.queryByText("alpha")).toBeNull();
    expect(view.A.getAllByRole("listitem")).toHaveLength(1);
    expect(view.B.getAllByRole("listitem")).toHaveLength(2);
    // Occurrence ids are per owner: both start from the same first id, neither continues the other's count.
    expect(a.store.getState().activity.map((e) => e.id)).toEqual([b.store.getState().activity[0]!.id]);
    expect(view.A.getByRole("textbox")).toHaveValue("draft for A");
    expect(view.B.getByRole("textbox")).toHaveValue("draft for B");
  });

  it("restores a failed send to the right composer and shows its error only there", async () => {
    const a = owner(), b = owner();
    const failing = { send: vi.fn(() => false), retry: vi.fn() };
    const view = mount({ store: a.store, client: failing }, b);
    await userEvent.type(view.A.getByRole("textbox"), "lost words");
    await userEvent.type(view.B.getByRole("textbox"), "kept words");
    await userEvent.click(view.A.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(view.A.getByRole("textbox")).toHaveValue("lost words"));
    expect(a.store.getState().error).toBe("send_failed");
    expect(a.store.getState().messages).toEqual([]);
    expect(b.store.getState().error).toBeNull();
    expect(view.B.getByRole("textbox")).toHaveValue("kept words");
    expect(b.socket.sent).toEqual([]);
  });

  it("sends and records a prompt only on the owner whose composer sent it", async () => {
    const a = owner(), b = owner();
    const view = mount(a, b);
    await userEvent.type(view.B.getByRole("textbox"), "for B");
    await userEvent.click(view.B.getByRole("button", { name: "Send" }));
    expect(b.socket.sent).toHaveLength(1);
    expect(a.socket.sent).toEqual([]);
    expect(b.store.getState().messages.map((m) => m.text)).toEqual(["for B"]);
    expect(a.store.getState().messages).toEqual([]);
  });

  it("ignores a late frame from an owner that closed, without touching its sibling", () => {
    const a = owner(), b = owner();
    mount(a, b);
    act(() => b.socket.frame({ type: "text", text: "live" }));
    a.client.close();
    const closedState = a.store.getState();
    act(() => a.socket.frame({ type: "text", text: "stale" }));
    act(() => a.socket.frame({ type: "activity", category: "upstream_warning" }));
    expect(a.store.getState()).toBe(closedState);
    expect(b.store.getState().messages.map((m) => m.text)).toEqual(["live"]);
    expect(b.store.getState().activity).toEqual([]);
  });

  it("control: owners sharing one store DO leak, so the isolation checks above can fail", () => {
    const shared = createTaskStore();
    const mk = () => {
      const sockets: FakeSocket[] = [];
      connect({ store: shared, token: "t", socket: () => { const s = new FakeSocket(); sockets.push(s); return s as unknown as WebSocket; }, delay: () => 100 });
      act(() => sockets[0]!.onopen?.());
      return { store: shared, socket: sockets[0]! } as Owner;
    };
    expect(leaks(mk(), mk())).toBe(true);
    expect(leaks(owner(), owner())).toBe(false);
  });

  it("has no singleton fallback: a view outside any owner throws", () => {
    const Probe = () => { useOwner((s) => s.messages); return null; };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Probe />)).toThrow(/no task owner/);
    quiet.mockRestore();
  });
});
