import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { queueOf } from "../bridge/queue";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { FieldArea } from "../ui/Field";
import { QueuePanel } from "./QueuePanel";

afterEach(() => { cleanup(); sessionStorage.clear(); });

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

it("counts a held first message as waiting, and the reload notice goes once the person writes into the queue", async () => {
  await i18n.changeLanguage("en");
  sessionStorage.clear();
  const store = createTaskStore();
  const queue = queueOf(store);
  queue.addFirst("first of the task", undefined, null);
  queue.store.setState({ paused: "stopped" });
  const view = <TaskOwner store={store}><QueuePanel composer="composer" fits={() => true} /></TaskOwner>;
  render(view).unmount();
  expect(Object.keys(sessionStorage).map((key) => sessionStorage.getItem(key))).toEqual(["1"]);
  // Drawn again with the message still there: nothing was lost.
  render(view).unmount();
  expect(document.querySelector("[data-queue-reload]")).toBeNull();
  // A new page: the message is gone.
  const fresh = createTaskStore();
  render(<TaskOwner store={fresh}><QueuePanel composer="composer" fits={() => true} /></TaskOwner>);
  expect(document.querySelector("[data-queue-reload]")).toHaveTextContent(en["queue.reload_lost_one"]);
  act(() => { queueOf(fresh).add("written again", []); });
  expect(document.querySelector("[data-queue-reload]")).toBeNull();
  sessionStorage.clear();
});

it("gives the focus back to Clear all when a click did not put it there", async () => {
  await i18n.changeLanguage("en");
  const store = createTaskStore();
  const queue = queueOf(store);
  queue.add("one", []);
  queue.add("two", []);
  queue.store.setState({ paused: "stopped" });
  render(<TaskOwner store={store}><QueuePanel composer="composer" fits={() => true} /></TaskOwner>);
  const clear = screen.getByRole("button", { name: en["queue.clear"] });
  // Safari does not focus a button that is clicked.
  fireEvent.click(clear);
  expect(screen.getByRole("dialog")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(clear).toHaveFocus();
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

// #601: a first message shows only while held; un-pausing must not take the row, and the words, from under the editor.
it.each(["resume", "safety retry"] as const)("keeps the first message's editor and its words through a %s", async (how) => {
  await i18n.changeLanguage("en");
  const store = createTaskStore();
  store.getState().setConnection("open");
  const queue = queueOf(store);
  queue.addFirst("first of the task", undefined, null);
  queue.store.setState(how === "resume" ? { paused: "stopped" } : { wanted: { sandbox: "read-only", ask: false } });
  render(<TaskOwner store={store}><QueuePanel composer="composer" fits={() => true} /></TaskOwner>);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Edit waiting message 1" }));
  await user.type(screen.getByRole("textbox", { name: "Waiting message 1" }), ", with more");
  // The Resume button is off while a row is edited; what else lets the line go on leaves the editor where it is.
  if (how === "resume") expect(screen.getByRole("button", { name: en["queue.resume"] })).toBeDisabled();
  act(() => (how === "resume" ? queue.resume() : queue.store.setState({ wanted: null })));
  expect(screen.getByRole("textbox", { name: "Waiting message 1" })).toHaveValue("first of the task, with more");
  await user.click(screen.getByRole("button", { name: en["queue.save"] }));
  expect(queue.store.getState().items[0]).toMatchObject({ text: "first of the task, with more" });
  expect(screen.queryByRole("listitem")).toBeNull();
});

it.each(["save", "cancel", "remove"] as const)("turns Resume off while a row is edited, and on again after %s", async (how) => {
  await i18n.changeLanguage("en");
  const store = createTaskStore();
  store.getState().setConnection("open");
  const queue = queueOf(store);
  queue.add("first waiting message", []);
  queue.add("second waiting message", []);
  queue.pause("stopped");
  render(<TaskOwner store={store}><QueuePanel composer="composer" fits={() => true} /></TaskOwner>);
  const resume = () => screen.getByRole("button", { name: en["queue.resume"] });
  const user = userEvent.setup();
  expect(resume()).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Edit waiting message 1" }));
  expect(resume()).toBeDisabled();
  // And says why, by the editor's own line.
  expect(resume()).toHaveAccessibleDescription(/Sending waits until you finish/);
  expect(screen.getByRole("button", { name: en["queue.clear"] })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Remove waiting message 2" })).toBeEnabled();
  if (how === "remove") act(() => { queue.remove(queue.store.getState().items[0]!.id); });
  else await user.click(screen.getByRole("button", { name: en[how === "save" ? "queue.save" : "queue.cancel"] }));
  expect(resume()).toBeEnabled();
});
