import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { queueOf } from "../bridge/queue";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import { FieldArea } from "../ui/Field";
import { QueuePanel } from "./QueuePanel";

afterEach(cleanup);

it("only renders Send now for eligible rows and passes the selected row ID", async () => {
  await i18n.changeLanguage("en");
  const store = createTaskStore();
  const queue = queueOf(store);
  queue.add("first waiting message", []);
  queue.add("second waiting message", []);
  const second = queue.store.getState().items[1]!;
  const onSteer = vi.fn();
  const view = (canSteer?: (id: string) => boolean) => (
    <TaskOwner store={store}>
      <QueuePanel composer="composer" fits={() => true} canSteer={canSteer} onSteer={onSteer} />
    </TaskOwner>
  );
  const { rerender } = render(view());
  expect(screen.queryByRole("button", { name: /Send now/ })).toBeNull();
  rerender(view((id) => id === second.id));
  const [firstRow, secondRow] = screen.getAllByRole("listitem");
  expect(within(firstRow!).queryByRole("button", { name: /Send now/ })).toBeNull();
  const send = within(secondRow!).getByRole("button", { name: "Send now: waiting message 2" });
  expect(send).toHaveTextContent("Send now");
  send.focus();
  await userEvent.setup().keyboard("{Enter}");
  expect(onSteer).toHaveBeenCalledExactlyOnceWith(second.id);
  expect(send).toHaveFocus();
});

it("keeps the pending row in place without row actions and moves focus when the action disappears", async () => {
  await i18n.changeLanguage("en");
  const store = createTaskStore();
  const queue = queueOf(store);
  queue.add("first waiting message", []);
  queue.add("second waiting message", []);
  const first = queue.store.getState().items[0]!;
  const view = (steerId?: string) => (
    <TaskOwner store={store}>
      <QueuePanel composer="composer" fits={() => true} steerId={steerId} canSteer={() => steerId === undefined} onSteer={vi.fn()} />
      <FieldArea id="composer" aria-label="Composer" />
    </TaskOwner>
  );
  const { rerender } = render(view());
  screen.getByRole("button", { name: "Send now: waiting message 1" }).focus();
  const [firstRow, secondRow] = screen.getAllByRole("listitem");
  rerender(view(first.id));
  expect(screen.getAllByRole("listitem")).toEqual([firstRow, secondRow]);
  expect(firstRow).toHaveTextContent("first waiting message");
  expect(within(firstRow!).getByText("Sending into the running reply. chela reads it at its next step.")).toBeVisible();
  expect(within(firstRow!).queryByRole("button")).toBeNull();
  expect(within(secondRow!).getByRole("button", { name: "Edit waiting message 2" })).toBeEnabled();
  expect(screen.getByRole("textbox", { name: "Composer" })).toHaveFocus();
  const edit = within(secondRow!).getByRole("button", { name: "Edit waiting message 2" });
  edit.focus();
  rerender(view());
  expect(edit).toHaveFocus();
  expect(within(firstRow!).getByRole("button", { name: "Send now: waiting message 1" })).toBeEnabled();
});

it("keeps saying that an unconfirmed message may be sent twice, also once the list goes on", async () => {
  await i18n.changeLanguage("en");
  const store = createTaskStore();
  const queue = queueOf(store);
  queue.add("first waiting message", []);
  queue.add("second waiting message", []);
  const [first, second] = queue.store.getState().items;
  queue.store.setState({ paused: "lost", items: [first!, { ...second!, uncertainSteer: "r1" } as never] });
  render(<TaskOwner store={store}><QueuePanel composer="composer" fits={() => true} /></TaskOwner>);
  const line = "chela may have read this already. Remove it if you don't want it sent again.";
  const [firstRow, secondRow] = screen.getAllByRole("listitem");
  expect(within(secondRow!).getByText(line)).toBeVisible();
  expect(within(firstRow!).queryByText(line)).toBeNull();
  expect(within(secondRow!).getByRole("button", { name: "Remove waiting message 2" })).toBeEnabled();
  await userEvent.setup().click(screen.getByRole("button", { name: "Resume" }));
  expect(screen.getByText(line)).toBeVisible();
});

it("does not say messages were lost to a reload when the view is only drawn again", async () => {
  await i18n.changeLanguage("en");
  sessionStorage.clear();
  const store = createTaskStore();
  const queue = queueOf(store);
  queue.add("first waiting message", []);
  queue.add("second waiting message", []);
  const view = <TaskOwner store={store}><QueuePanel composer="composer" fits={() => true} /></TaskOwner>;
  render(view).unmount();
  render(view);
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(document.querySelector("[data-queue-reload]")).toBeNull();
  sessionStorage.clear();
});

it.each([
  ["queue.steerReturned", true],
  ["queue.said.resumed", false],
] as const)("shows %s on screen only when the person has to see it: %s", async (key, seen) => {
  await i18n.changeLanguage("en");
  const store = createTaskStore();
  const queue = queueOf(store);
  render(<TaskOwner store={store}><QueuePanel composer="composer" fits={() => true} /></TaskOwner>);
  const line = document.querySelector("[data-queue-announce]")!;
  expect(line).toHaveClass("sr-only");
  act(() => queue.store.setState({ said: { n: 1, key } }));
  expect(line).toHaveTextContent(i18n.t(key));
  expect(line.classList.contains("sr-only")).toBe(!seen);
});
