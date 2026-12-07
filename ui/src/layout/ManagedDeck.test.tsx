// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import "../i18n";
import { managementEvent } from "../bridge/management";
import { ManagedDeck } from "./ManagedDeck";

class FixtureSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  sent: string[] = [];
  closed = false;
  send(value: string) { this.sent.push(value); }
  close() { this.closed = true; this.onclose?.(); }
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };

it("keeps two live clients and drafts independent across selection and closes an inactive task", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = vi.fn((url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  });
  const close = vi.fn();
  const create = vi.fn();
  const snapshot = managementEvent(JSON.stringify({ type: "snapshot", tasks: [initial, other] }));
  if (!snapshot || snapshot.type !== "snapshot") throw new Error("valid fixture");
  const props = { token: "fixture", connected: true, creating: false, open, close, create };
  const view = render(<ManagedDeck {...props} tasks={snapshot.tasks} />);
  expect(open).toHaveBeenCalledTimes(2);
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const b = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
  act(() => { a.onopen?.(); b.onopen?.(); });

  const active = () => within(screen.getByRole("tabpanel"));
  const user = userEvent.setup();
  await user.type(active().getByRole("textbox"), "draft A");
  const tab = screen.getByRole("tab", { name: "Task 1" });
  tab.focus();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByRole("tab", { name: "Task 2" })).toHaveFocus();
  await user.type(active().getByRole("textbox"), "prompt B");
  await user.click(active().getByRole("button", { name: "Send" }));
  expect(a.sent).toEqual([]);
  expect(b.sent).toHaveLength(1);
  await user.click(tab);
  expect(active().getByRole("textbox")).toHaveValue("draft A");
  expect(open).toHaveBeenCalledTimes(2);

  await user.click(screen.getByRole("button", { name: "Close Task 2" }));
  expect(close).toHaveBeenCalledWith(second);
  expect(create).not.toHaveBeenCalled();
  view.rerender(<ManagedDeck {...props} tasks={snapshot.tasks.slice(0, 1)} />);
  expect(b.closed).toBe(true);
  expect(a.closed).toBe(false);
  act(() => b.frame({ type: "text", text: "closed task" }));
  expect(active().queryByText("closed task")).toBeNull();
  expect(active().getByRole("textbox")).toHaveValue("draft A");
});
