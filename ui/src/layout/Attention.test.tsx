// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { ManagedApp } from "../ManagedApp";

class FixtureSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  send() {}
  close() { this.onclose?.(); }
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

function setup() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [initial, other] }));
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const b = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
  act(() => { a.onopen?.(); b.onopen?.(); });
  const updates = () => screen.getByRole("status", { name: i18n.t("tabs.updates") });
  const tab = (name: string | RegExp) => screen.getByRole("tab", { name });
  return { a, b, updates, tab, sockets };
}
const end = (socket: FixtureSocket, ...more: object[]) =>
  act(() => { for (const f of [{ type: "turn_started" }, ...more, { type: "turn_ended", stop_reason: "done" }]) socket.frame(f); });

it("marks a task that asks for approval behind another tab, announces it once, and clears when answered", async () => {
  const user = userEvent.setup();
  const { b, updates, tab } = setup();
  expect(tab("Task 2").textContent).toBe("Task 2");
  act(() => b.frame({ type: "approval_status", waiting: true }));
  const marked = tab(/^Task 2,\s*Needs your OK$/);
  expect(marked).toHaveTextContent("Needs your OK");
  expect(tab("Task 1")).not.toHaveAttribute("aria-label");
  expect(updates()).toHaveTextContent("Task 2 needs your OK.");
  // The announcement node is not re-created while the kind is unchanged.
  const node = within(updates()).getByText("Task 2 needs your OK.");
  act(() => b.frame({ type: "approval_status", waiting: true }));
  expect(within(updates()).getByText("Task 2 needs your OK.")).toBe(node);
  // The panel is named by its tab, so its name follows the tab's.
  expect(document.getElementById(`panel-${second}`)).toHaveAttribute("aria-labelledby", marked.id);
  await user.click(marked);
  expect(updates()).not.toHaveTextContent("needs your OK");
  expect(tab(/^Task 2/)).toHaveTextContent("Needs your OK");
  act(() => b.frame({ type: "approval_status", waiting: false }));
  expect(tab("Task 2").textContent).toBe("Task 2");
});

it("works while Settings is shown, and the marker is gone state-wise untouched by the sockets", async () => {
  const user = userEvent.setup();
  const { b, updates, tab, sockets } = setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  const before = sockets.size;
  act(() => b.frame({ type: "approval_status", waiting: true }));
  expect(tab(/^Task 2,\s*Needs your OK$/)).toBeVisible();
  expect(updates()).toHaveTextContent("Task 2 needs your OK.");
  await user.click(tab(/^Task 2/));
  expect(screen.getByRole("tabpanel", { name: /^Task 2/ })).toBeVisible();
  expect(sockets.size).toBe(before);
});

it("a reply that finishes out of sight is 'New reply', and selecting the task clears it", async () => {
  const user = userEvent.setup();
  const { b, updates, tab } = setup();
  end(b);
  expect(tab(/^Task 2,\s*New reply$/)).toHaveTextContent("New reply");
  expect(updates()).toHaveTextContent("Task 2 has a new reply.");
  await user.click(tab(/^Task 2/));
  expect(tab("Task 2").textContent).toBe("Task 2");
  expect(updates()).not.toHaveTextContent("new reply");
});

it("a failed turn out of sight is 'Needs a look'; the visible task gets no marker or announcement", () => {
  const { a, b, updates, tab } = setup();
  act(() => { b.frame({ type: "turn_started" }); b.frame({ type: "turn_failed", reason: "sign_in_required" }); b.frame({ type: "turn_ended", stop_reason: "error" }); });
  expect(tab(/^Task 2,\s*Needs a look$/)).toBeInTheDocument();
  expect(updates()).toHaveTextContent("Task 2 stopped before it finished. Open it to see why.");
  end(a);
  expect(tab("Task 1").textContent).toBe("Task 1");
  expect(updates()).not.toHaveTextContent("Task 1 has");
});

it("a task on Settings counts as out of sight even when selected", async () => {
  const user = userEvent.setup();
  const { a, updates, tab } = setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  end(a);
  expect(tab(/^Task 1,\s*New reply$/)).toBeInTheDocument();
  expect(updates()).toHaveTextContent("Task 1 has a new reply.");
  await user.click(screen.getByRole("button", { name: "Tasks" }));
  expect(tab("Task 1").textContent).toBe("Task 1");
});

it("renders the chip and name in Thai", async () => {
  await i18n.changeLanguage("th");
  const { b, updates, tab } = setup();
  act(() => b.frame({ type: "approval_status", waiting: true }));
  expect(tab(/^งาน 2,\s*รอคุณอนุญาต$/)).toHaveTextContent("รอคุณอนุญาต");
  expect(updates()).toHaveTextContent("งาน 2 รอคุณอนุญาต");
});

it("gives the attention chip a roomy line height so Thai marks are not clipped (F13)", () => {
  const { b, tab } = setup();
  act(() => b.frame({ type: "approval_status", waiting: true }));
  const chip = within(tab(/Needs your OK/)).getByText("Needs your OK");
  expect(chip).toHaveClass("text-xs", "leading-5");
});
