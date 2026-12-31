import { cleanup, render, screen, within } from "@testing-library/react";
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
