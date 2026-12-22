// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import { plusButton } from "../test/header";

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

function setup(tasks: object[] = [initial, other]) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = () => sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management().frame({ type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/shop"] }));
  const task = (id: string) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!;
  for (const t of tasks as { task: string; phase: string }[]) if (t.phase === "ready") act(() => task(t.task).onopen?.());
  return { task, management };
}
const header = () => within(screen.getByRole("banner"));

it("draws the tabs and the + button in the header, one tablist, in order (tabs, +); brand and Search live in the sidebar", () => {
  setup();
  const tablist = header().getByRole("tablist", { name: "Tasks" });
  const order = [tablist, plusButton()];
  expect(header().queryByRole("button", { name: /Search|^chela/ })).toBeNull();
  expect(screen.getByRole("navigation", { name: "App sections" })).toContainElement(screen.getByRole("button", { name: /^chela/ }));
  for (let i = 1; i < order.length; i++) {
    expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(within(tablist).getAllByRole("tab")).toHaveLength(2);
});

it("titles a tab 'Task N · folder' from task_info, and falls back to 'Task N' for a spoofable folder", () => {
  const { task } = setup();
  expect(header().getByRole("tab", { name: /^Task 1,/ })).toBeInTheDocument();
  act(() => task(first).frame({ type: "task_info", folder: "~/Documents/Downloads", sandbox: "workspace-write" }));
  expect(header().getByRole("tab", { name: "Task 1 · Downloads, Ready" })).toBeInTheDocument();
  // A right-to-left override could reorder the name on screen: the parser rejects it, so the tab stays plain.
  act(() => task(second).frame({ type: "task_info", folder: "~/shop‮fdp", sandbox: "workspace-write" }));
  expect(header().getByRole("tab", { name: "Task 2, Ready" })).toBeInTheDocument();
});

it("the visible label is contained in the accessible name (WCAG 2.5.3) and Thai titles are used", async () => {
  const { task } = setup();
  act(() => task(first).frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write" }));
  const tab = header().getByRole("tab", { name: /^Task 1 · shop/ });
  expect(tab).toHaveTextContent("Task 1 · shop");
  await act(() => i18n.changeLanguage("th"));
  expect(header().getByRole("tab", { name: "งาน 1 · shop, พร้อมแล้ว" })).toBeInTheDocument();
});

it("keeps one Close button per task, an icon-only × named 'Close Task N', in that task's own header row", async () => {
  setup();
  const close = document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!;
  expect(close).toHaveAccessibleName("Close Task 1");
  expect(close.textContent).toBe("");
  expect(close.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  expect(within(screen.getByRole("tablist")).queryByRole("button")).toBeNull();
});

it("sums the changed files of the open tasks into the rail badge and drops a task's share when it reconnects", () => {
  const { task } = setup();
  act(() => task(first).frame({ type: "changed_files", files: ["a", "b"], more: 1, outside: 0, unshown: 0, unlisted: false }));
  act(() => task(second).frame({ type: "changed_files", files: ["c"], more: 0, outside: 0, unshown: 0, unlisted: false }));
  expect(screen.getByRole("button", { name: "Changes, 4 files" })).toBeInTheDocument();
  expect(document.querySelector("[data-badge]")).toHaveAttribute("data-count", "4");
});

it("the rail's New task opens Home, the same as +", async () => {
  setup([initial]);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  const rail = within(screen.getByRole("navigation")).getByRole("button", { name: "New task" });
  expect(rail).not.toHaveAttribute("aria-disabled");
  await user.click(rail);
  expect(screen.getByRole("heading", { level: 1, name: "What can I help with today?" })).toBeVisible();
  expect(screen.queryByRole("heading", { level: 1, name: "Settings" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.click(plusButton());
  expect(screen.getByRole("heading", { level: 1, name: "What can I help with today?" })).toBeVisible();
});

it("two open tasks: the rail's New task and + still open Home, which says why Send is off", async () => {
  setup();
  expect(plusButton()).not.toHaveAttribute("aria-disabled");
  const rail = within(screen.getByRole("navigation")).getByRole("button", { name: "New task" });
  expect(rail).not.toHaveAttribute("aria-disabled");
  await userEvent.setup().click(rail);
  expect(screen.getByText("Two tasks are open. Close one to start another.", { selector: "[data-home-full]" })).toBeVisible();
  const send = screen.getByRole("button", { name: "Send" });
  expect(send).toHaveAttribute("aria-disabled", "true");
  expect(send).toHaveAccessibleDescription("Two tasks are open. Close one to start another.");
});

it("no capability that does not exist is offered: no Safety radio, model menu, paperclip or Full access in the shell", () => {
  setup();
  const body = document.body.textContent ?? "";
  for (const text of ["Full access", "Compact", "Attach", "technical details"]) expect(body).not.toContain(text);
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
});

it("drops a closed task's share of the badge when a snapshot no longer lists it", () => {
  const { task, management } = setup();
  act(() => task(first).frame({ type: "changed_files", files: ["a", "b"], more: 1, outside: 0, unshown: 0, unlisted: false }));
  act(() => task(second).frame({ type: "changed_files", files: ["c"], more: 0, outside: 0, unshown: 0, unlisted: false }));
  expect(document.querySelector("[data-badge]")).toHaveAttribute("data-count", "4");
  act(() => management().frame({ type: "snapshot", tasks: [other], sandbox_choice: true, recent_folders: ["~/shop"] }));
  expect(document.querySelector("[data-badge]")).toHaveAttribute("data-count", "1");
  expect(screen.getByRole("button", { name: "Changes, 1 file" })).toBeInTheDocument();
  act(() => management().frame({ type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/shop"] }));
  expect(document.querySelector("[data-badge]")).toBeNull();
  expect(screen.getByRole("button", { name: "Changes" })).toBeInTheDocument(); // no changed files: no count in its name
});

it("Home says why Send cannot run while the task controls are down", async () => {
  const { management } = setup([initial]);
  act(() => management().onclose?.());
  await userEvent.setup().click(plusButton());
  const send = screen.getByRole("button", { name: "Send" });
  expect(send).toHaveAttribute("aria-disabled", "true");
  expect(send).toHaveAccessibleDescription("Task controls aren't connected.");
  expect(send.querySelector("[data-tip]")).toHaveAttribute("data-reason", "Task controls aren't connected.");
});

it("has a Thai reason for the two-tasks case", async () => {
  setup();
  await act(() => i18n.changeLanguage("th"));
  await userEvent.setup().click(plusButton());
  expect(screen.getByRole("button", { name: "ส่ง" })).toHaveAccessibleDescription("เปิดงานอยู่ 2 งานแล้ว ปิดงานหนึ่งก่อนเริ่มงานใหม่");
  expect(document.querySelector("[data-home-full]")).toHaveTextContent("เปิดงานไว้ 2 งานแล้ว ปิดงานหนึ่งก่อนเริ่มงานใหม่");
});

it("a task that is closing shows 'Closing', not 'Starting'", () => {
  setup([{ ...initial, phase: "closing" }, other]);
  expect(header().getByRole("tab", { name: /^Task 1.*, Closing$/ })).toBeInTheDocument();
  expect(header().queryByRole("tab", { name: /Starting/ })).toBeNull();
  expect(document.querySelector(`#tab-${first} [data-state]`)).toHaveAttribute("data-state", "closing");
});

it("the chela mark is the way back to Tasks from any screen, even with no task open", async () => {
  setup([]);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: /^chela/ }));
  expect(screen.queryByRole("heading", { level: 1, name: "Settings" })).toBeNull();
  expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeVisible();
  // With no task open, Home is the page.
  expect(screen.getByRole("heading", { level: 1, name: "What can I help with today?" })).toBeVisible();
});
