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
  expect(screen.getByRole("tab", { name: "Task 1, Ready" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  apply(store, { type: "approval_status", waiting: true });
  const tab = screen.getByRole("tab", { name: "Task 1, Needs your OK" });
  expect(tab).toHaveAttribute("aria-selected", "false");
  const status = screen.getByText("Task 1 needs your OK.").closest('[role="status"]')!;
  expect(tablist.contains(status)).toBe(false);
  expect(within(tablist).getAllByRole("tab")).toHaveLength(1);
  await user.click(tab);
  expect(screen.queryByText("Task 1 needs your OK.")).toBeNull();
  expect(screen.getByRole("tab", { name: "Task 1, Needs your OK" })).toHaveAttribute("aria-selected", "true");
});

it("CLI: a reply finished behind Settings is announced and clears on return", async () => {
  const user = userEvent.setup();
  const store = setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  apply(store, { type: "turn_started" }, { type: "turn_ended", stop_reason: "done" });
  expect(screen.getByRole("tab", { name: "Task 1, Done" })).toBeInTheDocument();
  expect(screen.getByText("Task 1 has a new reply.")).toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
  expect(screen.queryByText("Task 1 has a new reply.")).toBeNull();
});

it("CLI: one Tab stop, a named tablist, and the tab controls a labelled tabpanel (F6)", async () => {
  setup();
  const tablist = screen.getByRole("tablist", { name: "Tasks" });
  const [task] = within(tablist).getAllByRole("tab") as HTMLElement[];
  const panel = document.getElementById(task!.getAttribute("aria-controls")!)!;
  expect(panel).toHaveAttribute("role", "tabpanel");
  expect(panel).toHaveAttribute("aria-labelledby", task!.id);
  expect(screen.getByRole("tabpanel", { name: /^Task 1/ })).toBe(panel);
  // The unavailable New task button stays focusable and says why, to the eye and to a screen reader.
  const plus = within(screen.getByRole("banner")).getByRole("button", { name: "New task" });
  expect(plus).toHaveAttribute("aria-disabled", "true");
  expect(plus).toHaveAccessibleDescription("This window runs one task.");
  expect(plus.querySelector("[data-tip]")).toHaveAttribute("data-reason", "This window runs one task.");
});

it("has one h1 on the Tasks screen (F12)", () => {
  setup();
  expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeInTheDocument();
});

it("CLI: the Changes badge counts the task's changed files", () => {
  const store = setup();
  apply(store, { type: "changed_files", files: ["a"], more: 2, outside: 0, unshown: 0, unlisted: false });
  expect(screen.getByRole("button", { name: "Changes, 3 files" })).toBeInTheDocument();
});
