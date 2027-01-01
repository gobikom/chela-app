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
  const tab = (name: string | RegExp) => screen.getByRole("tab", { name: typeof name === "string" ? new RegExp(`^${name},`) : name });
  return { a, b, updates, tab, sockets };
}
const end = (socket: FixtureSocket, ...more: object[]) =>
  act(() => { for (const f of [{ type: "turn_started" }, ...more, { type: "turn_ended", stop_reason: "done" }]) socket.frame(f); });

it("a task that needs approval behind another tab shows 'Needs your OK' on its tab, announces it once, and clears when answered", async () => {
  const user = userEvent.setup();
  const { b, updates, tab } = setup();
  expect(tab("Task 2")).toHaveAccessibleName(/^Task 2, (Ready|Done)$/);
  act(() => b.frame({ type: "approval_status", waiting: true }));
  const marked = tab(/^Task 2,\s*Needs your OK$/);
  expect(marked).toHaveAttribute("title", "\u2068Task 2\u2069 — Needs your OK");
  expect(marked.querySelector("[data-state=need]")).toHaveTextContent("!");
  expect(tab("Task 1")).toHaveAccessibleName("Task 1, Ready");
  expect(updates()).toHaveTextContent("Task 2 needs your OK.");
  // The announcement node is not re-created while the kind is unchanged.
  const node = within(updates()).getByText("Task 2 needs your OK.");
  act(() => b.frame({ type: "approval_status", waiting: true }));
  expect(within(updates()).getByText("Task 2 needs your OK.")).toBe(node);
  // The panel is named by its tab, so its name follows the tab's.
  expect(document.getElementById(`panel-${second}`)).toHaveAttribute("aria-labelledby", marked.id);
  await user.click(marked);
  expect(updates()).not.toHaveTextContent("needs your OK");
  expect(tab(/^Task 2/)).toHaveAccessibleName("Task 2, Needs your OK");
  act(() => b.frame({ type: "approval_status", waiting: false }));
  expect(tab("Task 2")).toHaveAccessibleName(/^Task 2, (Ready|Done)$/);
});

it("state words and announcements still work while Settings is shown, without opening or closing any socket", async () => {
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

it("a reply that finishes out of sight shows 'Done' and a 'new reply' announcement; selecting the task clears the announcement", async () => {
  const user = userEvent.setup();
  const { b, updates, tab } = setup();
  end(b);
  expect(tab(/^Task 2,\s*Done$/)).toHaveAttribute("aria-selected", "false");
  expect(updates()).toHaveTextContent("Task 2 has a new reply.");
  await user.click(tab(/^Task 2/));
  expect(tab("Task 2")).toHaveAccessibleName(/^Task 2, (Ready|Done)$/);
  expect(updates()).not.toHaveTextContent("new reply");
});

it("a failed turn out of sight shows 'Can't continue' and announces it; the visible task gets no announcement", () => {
  const { a, b, updates, tab } = setup();
  act(() => { b.frame({ type: "turn_started" }); b.frame({ type: "turn_failed", reason: "sign_in_required" }); b.frame({ type: "turn_ended", stop_reason: "error" }); });
  expect(tab(/^Task 2,\s*Can't continue$/)).toBeInTheDocument();
  expect(updates()).toHaveTextContent("Task 2 stopped before it finished. Open it to see why.");
  end(a);
  expect(tab("Task 1")).toHaveAccessibleName(/^Task 1, (Ready|Done)$/);
  expect(updates()).not.toHaveTextContent("Task 1 has");
});

it("a task on Settings counts as out of sight even when selected", async () => {
  const user = userEvent.setup();
  const { a, updates, tab } = setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  end(a);
  expect(tab(/^Task 1,\s*Done$/)).toBeInTheDocument();
  expect(updates()).toHaveTextContent("Task 1 has a new reply.");
  await user.click(tab("Task 1"));
  expect(tab("Task 1")).toHaveAccessibleName(/^Task 1, (Ready|Done)$/);
});

it("renders the state words and announcements in Thai", async () => {
  await i18n.changeLanguage("th");
  const { b, updates, tab } = setup();
  act(() => b.frame({ type: "approval_status", waiting: true }));
  expect(tab(/^งาน 2,\s*รอคุณอนุญาต$/)).toHaveAttribute("title", "\u2068งาน 2\u2069 — รอคุณอนุญาต");
  expect(updates()).toHaveTextContent("งาน 2 รอคุณอนุญาต");
});

it("draws a status icon plus words for each reachable state, never colour alone", () => {
  const { a, b, tab } = setup();
  expect(tab("Task 1").querySelector("[data-state=ready]")).toBeInTheDocument();
  act(() => b.frame({ type: "turn_started" }));
  expect(tab("Task 2").querySelector("[data-state=run]")).toBeInTheDocument();
  expect(tab("Task 2")).toHaveAccessibleName("Task 2, Working");
  act(() => b.frame({ type: "turn_ended", stop_reason: "interrupted" }));
  expect(tab("Task 2")).toHaveAccessibleName("Task 2, Can't continue");
  end(a);
  expect(tab("Task 1")).toHaveAccessibleName("Task 1, Done");
  act(() => a.frame({ type: "approval_status", waiting: true }));
  expect(tab("Task 1")).toHaveAccessibleName("Task 1, Needs your OK");
  // The accessible name contains the visible label (WCAG 2.5.3).
  expect(tab("Task 1")).toHaveTextContent("Task 1");
});
