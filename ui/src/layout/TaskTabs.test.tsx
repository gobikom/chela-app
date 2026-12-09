import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { App } from "../App";
import { createTaskStore } from "../bridge/store";

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

function setup() {
  const store = createTaskStore();
  const open = () => ({ close: vi.fn(), send: vi.fn(), readyState: 0 }) as unknown as WebSocket;
  render(<App store={store} token="tok" open={open} />);
  act(() => store.getState().setConnection("open"));
  return store;
}
const apply = (store: ReturnType<typeof createTaskStore>, ...events: object[]) =>
  act(() => { for (const event of events) store.getState().apply(event as never); });

it("CLI: marks the task tab while Settings is shown, announces through a sibling status region, then stays for approval", async () => {
  const user = userEvent.setup();
  const store = setup();
  const tablist = screen.getByRole("tablist");
  expect(screen.getByRole("tab", { name: "Task 1" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  apply(store, { type: "approval_status", waiting: true });
  const tab = screen.getByRole("tab", { name: /^Task 1,\s*Needs your OK$/ });
  expect(tab).toHaveTextContent("Needs your OK");
  const status = screen.getByText("Task 1 needs your OK.").closest('[role="status"]')!;
  expect(tablist.contains(status)).toBe(false);
  expect(within(tablist).getAllByRole("tab")).toHaveLength(2);
  await user.click(tab);
  expect(screen.queryByText("Task 1 needs your OK.")).toBeNull();
  expect(screen.getByRole("tab", { name: /^Task 1,\s*Needs your OK$/ })).toBeInTheDocument();
});

it("CLI: a reply finished behind Settings is 'New reply' and clears on return", async () => {
  const user = userEvent.setup();
  const store = setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  apply(store, { type: "turn_started" }, { type: "turn_ended", stop_reason: "done" });
  expect(screen.getByRole("tab", { name: /^Task 1,\s*New reply$/ })).toBeInTheDocument();
  expect(screen.getByText("Task 1 has a new reply.")).toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: /^Task 1,\s*New reply$/ }));
  expect(screen.getByRole("tab", { name: "Task 1" })).toBeInTheDocument();
});

it("CLI: one Tab stop, a named tablist, and the tab controls a labelled tabpanel (F6)", async () => {
  setup();
  const tablist = screen.getByRole("tablist", { name: "Tasks" });
  const [task, soon] = within(tablist).getAllByRole("tab") as HTMLElement[];
  expect(soon).toHaveAttribute("tabindex", "-1");
  expect(soon).toHaveAttribute("aria-disabled", "true");
  expect(soon).not.toHaveAttribute("aria-controls");
  const panel = document.getElementById(task!.getAttribute("aria-controls")!)!;
  expect(panel).toHaveAttribute("role", "tabpanel");
  expect(panel).toHaveAttribute("aria-labelledby", task!.id);
  expect(screen.getByRole("tabpanel", { name: "Task 1" })).toBe(panel);
  // Only the task tab is reachable by Tab: roving index puts "New task" out of the sequence.
  await userEvent.setup().tab();
  const stops = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].filter((el) => el.tabIndex >= 0);
  expect(stops).toEqual([task]);
});

it("has one h1 on the Tasks screen (F12)", () => {
  setup();
  expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeInTheDocument();
});

it("CLI: arrows, Home and End rove focus between the task tab and the disabled New task tab (F6)", async () => {
  const user = userEvent.setup();
  setup();
  const [task, soon] = screen.getAllByRole("tab");
  task!.focus();
  await user.keyboard("{ArrowRight}");
  expect(soon).toHaveFocus();
  await user.keyboard("{ArrowRight}");
  expect(task).toHaveFocus();
  await user.keyboard("{ArrowLeft}");
  expect(soon).toHaveFocus();
  await user.keyboard("{Home}");
  expect(task).toHaveFocus();
  await user.keyboard("{End}");
  expect(soon).toHaveFocus();
  // Activating the disabled tab does nothing: the task stays the selected tab.
  await user.keyboard("{Enter}");
  expect(task).toHaveAttribute("aria-selected", "true");
  expect(soon).toHaveAttribute("aria-selected", "false");
  expect(soon).toHaveAttribute("tabindex", "-1");
});
